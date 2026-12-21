// What a customer or staff wrote on a return (the line's customer note, the return's note, a decline note) is free text
// about a customer. An agent key without customer_pii reads returns with that text empty: the return itself, an order's returns, the list, and the
// approvals that carry a return's parameters or outcome. An agent with the scope, staff and the owner read it.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createKey } from "../governance/keys.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";

type Json = Record<string, any>;
const CANARY = ["my flat is 12 Elm St, buzz 4", "Ada rang from 416-555-0199", "Declined: Ada said she wore it twice"];

describe("a return's free text is a customer's data", () => {
  let w: OrderWorld;
  let staff: string, agent: string, piiAgent: string;
  let returnId = "";
  let orderNumber = 0;
  before(async () => {
    w = await orderWorld("f3retnote");
    const staffKey = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "sam@shop.test" });
    staff = staffKey.key;
    agent = (await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Returns bot", onBehalfOf: staffKey.id })).key;
    const pii = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "PII bot", onBehalfOf: staffKey.id });
    await w.t.pool.query("update base.cm__gov_keys set scopes = '{customer_pii}' where id = $1", [pii.id]);
    piiAgent = pii.key;

    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    orderNumber = order.number;
    const line = (await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id])).rows[0].id;
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: line, quantity: 2 }] }, 201);
    const asked = await w.ok("POST", `/orders/${order.number}/returns`, {
      returnLineItems: [{ lineItemId: line, quantity: 1, returnReason: "OTHER", customerNote: CANARY[0] }], note: CANARY[1],
    }, 201);
    returnId = asked.return.id;
    await w.ok("POST", `/returns/${returnId}/decline`, { declineReason: "OTHER", declineNote: CANARY[2], expectedVersion: asked.return.version });
  });
  after(async () => { await w.done(); });

  const read = async (key: string) => {
    const paths = [`/returns/${returnId}`, `/orders/${orderNumber}/returns`, "/returns", "/approvals?status=executed", "/approvals"];
    const out: string[] = [];
    for (const path of paths) {
      const res = await w.admin("GET", path, undefined, key);
      assert.equal(res.status, 200, `${path}: ${JSON.stringify(res.json)}`);
      out.push(JSON.stringify(res.json));
    }
    return out.join("\n");
  };

  test("an agent without customer_pii reads none of it", async () => {
    const seen = await read(agent);
    for (const text of CANARY) assert.ok(!seen.includes(text), `an agent without customer_pii read "${text}"`);
    assert.match(seen, /"returnReason":"OTHER"/, "the reason, a code, stays");
  });

  test("an agent with customer_pii, staff and the owner read all of it", async () => {
    for (const [who, key] of [["agent with customer_pii", piiAgent], ["staff", staff], ["owner", undefined]] as const) {
      const seen = key ? await read(key) : await read(undefined as unknown as string);
      for (const text of CANARY) assert.ok(seen.includes(text), `${who} did not read "${text}"`);
    }
  });
});
