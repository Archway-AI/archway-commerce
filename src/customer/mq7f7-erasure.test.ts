// Erasure by order reference and by address in free text.
// 1. A refund or hold planner stored the order the way the caller typed it ("01001", "001001", a legacy id with a zero in front, an upper-case UUID), which the
//    resolver accepts, so erasure that matched the number, the legacy id or the lower-case UUID missed the request, its receipts and its stored answer.
//    Planners now store the resolved order id (as the return routes do), and the erasure compares references the way the resolver reads them, so rows written
//    before that are found too.
// 2. A request waiting for approval whose free text names the erased address ("goodwill for ann@...") is not about that person as a whole, so it stays; but
//    the address in its words goes, and only that token: a look-alike address (joann@..., ann@... with more domain) is another person's and stays as typed.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { withTx } from "../db/client.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";
import { redactCustomer } from "./privacy.ts";

const T = "ann.f7@example.test";
const JOANN = "joann.f7@example.test";

describe("erasure by order reference and by address in free text", () => {
  let w: OrderWorld;
  let agent: string;
  before(async () => {
    w = await orderWorld("f7erase");
    const staff = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam" });
    agent = (await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Ops bot", onBehalfOf: staff.id })).key;
  });
  after(async () => { await w.done(); });

  const requests = async (like: string) => (await w.t.pool.query(
    "select id, action, status, params, params::text as p, outcome::text as o from base.cm__gov_requests where org_id = $1 and (params::text like $2 or outcome::text like $2) order by created_at, id", [w.shop.orgId, `%${like}%`])).rows;
  const customerOf = async (orderId: string) => (await w.t.pool.query("select customer_id from base.cm__orders where id = $1", [orderId])).rows[0].customer_id as string;
  const erase = (customerId: string) => withTx(w.db, (tx) => redactCustomer(tx, w.shop.orgId, customerId, { by: "owner", reason: null }, true, new Date()));

  test("refunds that name an order in any form the resolver accepts store its id, and erasure finds them (and rows already stored in those forms)", async () => {
    const mine = await w.place([{ variant: w.shop.A, quantity: 3 }], { email: "ann.f7refs@example.test" });
    const bystander = await w.place([{ variant: w.shop.A, quantity: 3 }], { email: "bystander.f7refs@example.test" });
    const forms: [string, string][] = [
      ["number", String(mine.number)], ["one-zero", `0${mine.number}`], ["two-zeros", `00${mine.number}`],
      ["legacy", String(mine.legacyId)], ["legacy-zero", `0${mine.legacyId}`], ["uuid-upper", mine.id.toUpperCase()], ["uuid", mine.id],
    ];
    for (const [label, ref] of forms) {
      const r = await w.admin("POST", `/orders/${encodeURIComponent(ref)}/refunds`, { amountMinor: 100, reason: `zq7f7-refs-${label}` });
      assert.equal(r.status, 201, `${label}: ${JSON.stringify(r.json)}`);
    }
    assert.equal((await w.admin("POST", `/orders/${bystander.number}/refunds`, { amountMinor: 100, reason: "zq7f7-refs-bystander" })).status, 201);

    // The planner stores the resolved id, whatever was typed.
    const stored = await requests("zq7f7-refs-");
    const mineRows = stored.filter((r) => !r.p.includes("zq7f7-refs-bystander"));
    assert.equal(mineRows.length, forms.length);
    for (const r of mineRows) assert.equal(r.params.idOrNumber, mine.id, `stored ${r.params.idOrNumber}`);
    // Rows stored before that, in the forms as typed, are found as well: put each form back as the old planner wrote it.
    for (const [i, r] of mineRows.entries()) {
      await w.t.pool.query("update base.cm__gov_requests set params = jsonb_set(params, '{idOrNumber}', to_jsonb($3::text)) where org_id = $1 and id = $2", [w.shop.orgId, r.id, forms[i][1]]);
    }
    const bystanderBefore = (await requests("zq7f7-refs-bystander")).map((r) => [r.id, r.p, r.o]);
    assert.equal(bystanderBefore.length, 1);

    await erase(await customerOf(mine.id));

    assert.deepEqual((await requests("zq7f7-refs-")).filter((r) => !r.p.includes("bystander")).map((r) => `${r.action} ${r.p}`), [], "no request of the erased customer keeps its reason");
    const receipts = (await w.t.pool.query("select count(*)::int n from base.cm__gov_receipts where org_id = $1 and detail::text like '%zq7f7-refs-%' and detail::text not like '%bystander%'", [w.shop.orgId])).rows[0].n;
    assert.equal(receipts, 0);
    assert.deepEqual((await requests("zq7f7-refs-bystander")).map((r) => [r.id, r.p, r.o]), bystanderBefore, "another customer's request is not touched");
  });

  test("a hold request stores the resolved order id", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "ann.f7hold@example.test" });
    const res = await w.admin("POST", `/orders/0${order.number}/hold`, { resolution: "released", note: "zq7f7-hold checked" }, agent);
    assert.equal(res.status, 202, JSON.stringify(res.json));
    const [row] = await requests("zq7f7-hold");
    assert.equal(row.params.idOrNumber, order.id);
    assert.equal((await w.admin("POST", `/orders/${order.number}/hold`, { resolution: "released", note: "zq7f7-hold unknown" }, null)).status, 401);
  });

  test("a request waiting for approval loses the erased address from its words and nothing else of it; a look-alike address stays as typed", async () => {
    const mine = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: T });
    const other = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: JOANN });
    const hold = { "x-archway-approval": "required" };
    const ask = async (path: string, body: Json) => {
      const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, { method: "POST", headers: { authorization: `Bearer ${agent}`, "content-type": "application/json", ...hold }, body: JSON.stringify(body) });
      const answer = (await res.json()) as Json;
      assert.equal(res.status, 202, JSON.stringify(answer));
      return answer.requestId as string;
    };
    // The t7 case: a gift card whose note names the person it is a goodwill gesture for, asked for by an agent and waiting for a person.
    const giftT = await ask("/gift-cards", { initialValue: "25.00", note: `goodwill for ${T}` });
    const giftJoann = await ask("/gift-cards", { initialValue: "25.00", note: `goodwill for ${JOANN}` });
    // Words on someone else's order that name the erased address, in the places an address sits in a sentence; and look-alikes of it.
    const refundText = `Ask ${T}, (${T}), "${T}", ${T}. Not joann.f7@example.test, xann.f7@example.test, ann.f7@example.test.uk, ann.f7@example.test.5 or ann.f7@example.testing`;
    const refund = await ask(`/orders/${other.number}/refunds`, { amountMinor: 100, reason: refundText });
    const params = async (id: string) => (await w.t.pool.query("select params from base.cm__gov_requests where org_id = $1 and id = $2", [w.shop.orgId, id])).rows[0].params as Json;
    const joannBefore = await params(giftJoann);
    const refundBefore = await params(refund);

    await erase(await customerOf(mine.id));

    const gift = await params(giftT);
    assert.equal(gift.plan.note, "goodwill for [redacted]");
    assert.equal(gift.plan.initialMinor, 2500, "only the address goes, the rest of the request is kept");
    assert.equal(gift.redacted, undefined, "the request is not wiped: it is about the gift card, not the person");
    // Nothing else the request left behind holds the address either: its receipts and its stored answer.
    const left = (await w.t.pool.query(
      `select 'receipt' as k, detail::text as t from base.cm__gov_receipts where org_id = $1 and request_id = any($2::uuid[])
       union all select 'outcome', outcome::text from base.cm__gov_requests where org_id = $1 and id = any($2::uuid[])
       union all select 'outbox', outcome::text from base.cm__gov_outcome_outbox where org_id = $1 and request_id = any($2::uuid[])`, [w.shop.orgId, [giftT, refund]])).rows;
    assert.deepEqual(left.filter((r) => String(r.t).toLowerCase().includes(T)), [], "no receipt, answer or queued report keeps the address");
    assert.deepEqual(await params(giftJoann), joannBefore, "joann's request is another person's");
    const after = await params(refund);
    assert.equal(after.reason, `Ask [redacted], ([redacted]), "[redacted]", [redacted]. Not joann.f7@example.test, xann.f7@example.test, ann.f7@example.test.uk, ann.f7@example.test.5 or ann.f7@example.testing`);
    assert.deepEqual({ ...after, reason: null }, { ...refundBefore, reason: null }, "the rest of the refund request is kept");
    // The gift card the owner now approves carries no address.
    const approved = await w.admin("POST", `/approvals/${giftT}/approve`, {});
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    const notes = (await w.t.pool.query("select note from base.cm__gift_cards where org_id = $1 order by created_at", [w.shop.orgId])).rows.map((r) => r.note);
    assert.deepEqual(notes, ["goodwill for [redacted]"]);
  });
});
