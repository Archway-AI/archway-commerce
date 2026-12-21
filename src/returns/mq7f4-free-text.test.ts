// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// The decline half (a plain return, declined: the fence does not refuse a decline) runs; the exchange half stays skipped.
// Two places where staff's free text about a customer reached an agent without customer_pii.
//   1. A return's decline note was spelled into the order timeline's `detail` (GET /orders/:n), where no field name says it is free text.
//   2. An exchange line's discount description, which staff type, showed on the return, the order and the held request, and outlived erasure
//      in cm__return_exchange_lines.discount_description.
// The timeline keeps the note in its own field, which the guard hides; the description is free text by name and in the request's parameters;
// and erasure empties it on the erased customer's exchange lines, not a bystander's.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { withTx } from "../db/client.ts";
import { redactCustomer } from "../customer/privacy.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

const DECLINE = "zq-decline-canary told her twice";
const DISCOUNT = "zq-disc-canary goodwill for Ada";
const BYSTANDER = "zq-disc-bystander keeps this";

const readPaths = (declined: Json, exchanged: Json | null, exchangeReturnId: string) => [
  `/orders/${declined.number}`, ...(exchanged ? [`/orders/${exchanged.number}`] : []), `/orders/${declined.number}/returns`, ...(exchanged ? [`/orders/${exchanged.number}/returns`, `/returns/${exchangeReturnId}`] : []),
  "/returns", "/approvals?status=all", "/approvals?status=executed", "/orders?limit=5",
];

describe("a return's decline note is a customer's data", () => {
  let w: OrderWorld;
  let agent: string, owner: string;
  let declined: Json;

  before(async () => {
    w = await orderWorld("f4decline");
    owner = (await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "olive@shop.test" })).key;
    const staffKey = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "sam@shop.test" });
    agent = (await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Returns bot", onBehalfOf: staffKey.id })).key;
    declined = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "declined@example.com" });
    const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, declined.id]);
    await w.ok("POST", `/orders/${declined.number}/fulfillments`, {}, 201);
    const asked = await w.ok("POST", `/orders/${declined.number}/returns`, { returnLineItems: [{ lineItemId: line.id, quantity: 1, returnReason: "OTHER" }] }, 201);
    await w.ok("POST", `/returns/${asked.return.id}/decline`, { declineReason: "OTHER", declineNote: DECLINE, expectedVersion: asked.return.version });
  });
  after(async () => { await w.done(); });

  const read = async (key: string) => {
    const out: string[] = [];
    for (const path of readPaths(declined, null, "")) {
      const res = await w.admin("GET", path, undefined, key);
      assert.equal(res.status, 200, `${path}: ${JSON.stringify(res.json).slice(0, 200)}`);
      out.push(`${path} ${JSON.stringify(res.json)}`);
    }
    return out;
  };

  test("an agent without customer_pii cannot read the decline note; the owner reads it", async () => {
    const byAgent = await read(agent);
    const leaks = byAgent.filter((r) => r.includes(DECLINE)).map((r) => r.split(" ")[0]);
    assert.deepEqual(leaks, [], `an agent without customer_pii read "${DECLINE}"`);
    const timeline = byAgent.find((r) => r.startsWith(`/orders/${declined.number} `))!;
    assert.match(timeline, /declined/, "the decline itself stays on the timeline");
    const byOwner = (await read(owner)).join("\n");
    assert.ok(byOwner.includes(DECLINE), `the owner did not read "${DECLINE}"`);
  });
});

describe.skip("an exchange discount's description is a customer's data", () => {
  let w: OrderWorld;
  let agent: string, owner: string;
  let declined: Json, exchanged: Json, other: Json;
  let exchangeReturnId = "";

  async function exchange(order: Json, description: string) {
    const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    return (await w.ok("POST", `/orders/${order.number}/returns/create`, {
      returnLineItems: [{ lineItemId: line.id, quantity: 1, returnReason: "COLOR" }],
      exchangeLineItems: [{ variantId: w.shop.B.id, quantity: 1, appliedDiscount: { value: { percentage: 10 }, description } }],
    }, 201)).return;
  }

  before(async () => {
    w = await orderWorld("f4freetext");
    owner = (await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "olive@shop.test" })).key;
    const staffKey = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "sam@shop.test" });
    agent = (await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Returns bot", onBehalfOf: staffKey.id })).key;

    declined = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "declined@example.com" });
    const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, declined.id]);
    await w.ok("POST", `/orders/${declined.number}/fulfillments`, {}, 201);
    const asked = await w.ok("POST", `/orders/${declined.number}/returns`, { returnLineItems: [{ lineItemId: line.id, quantity: 1, returnReason: "OTHER" }] }, 201);
    await w.ok("POST", `/returns/${asked.return.id}/decline`, { declineReason: "OTHER", declineNote: DECLINE, expectedVersion: asked.return.version });

    exchanged = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "exchanged@example.com" });
    exchangeReturnId = (await exchange(exchanged, DISCOUNT)).id;
    other = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "bystander@example.com" });
    await exchange(other, BYSTANDER);
  });
  after(async () => { await w.done(); });

  const read = async (key: string) => {
    const paths = [`/orders/${declined.number}`, `/orders/${exchanged.number}`, `/orders/${declined.number}/returns`, `/orders/${exchanged.number}/returns`,
      `/returns/${exchangeReturnId}`, "/returns", "/approvals?status=all", "/approvals?status=executed", "/orders?limit=5"];
    const out: string[] = [];
    for (const path of paths) {
      const res = await w.admin("GET", path, undefined, key);
      assert.equal(res.status, 200, `${path}: ${JSON.stringify(res.json).slice(0, 200)}`);
      out.push(`${path} ${JSON.stringify(res.json)}`);
    }
    return out;
  };

  test.skip("an agent without customer_pii reads neither; the owner reads both", async () => {
    const byAgent = await read(agent);
    for (const text of [DECLINE, DISCOUNT]) {
      const leaks = byAgent.filter((r) => r.includes(text)).map((r) => r.split(" ")[0]);
      assert.deepEqual(leaks, [], `an agent without customer_pii read "${text}"`);
    }
    const timeline = byAgent.find((r) => r.startsWith(`/orders/${declined.number} `))!;
    assert.match(timeline, /declined/, "the decline itself stays on the timeline");
    const byOwner = (await read(owner)).join("\n");
    for (const text of [DECLINE, DISCOUNT]) assert.ok(byOwner.includes(text), `the owner did not read "${text}"`);
  });

  test.skip("erasure empties the erased customer's exchange discount descriptions, and no bystander's", async () => {
    await withTx(w.db, (tx) => redactCustomer(tx, w.shop.orgId, String(exchanged.customerId), { by: "owner", reason: null }, true, new Date()));
    const { rows } = await w.t.pool.query(
      "select order_id, discount_description from base.cm__return_exchange_lines where org_id = $1 and order_id = any($2::uuid[]) order by order_id",
      [w.shop.orgId, [exchanged.id, other.id]]);
    const byOrder = Object.fromEntries(rows.map((r) => [r.order_id, r.discount_description]));
    assert.equal(byOrder[exchanged.id], null, "the erased customer's description");
    assert.equal(byOrder[other.id], BYSTANDER, "a bystander's description");
  });
});
