// Free text a person wrote about a customer, on the records that hold it: a customer's privacy request reason, an order's staff comment and a return's customer note.
// An agent key without customer_pii reads none of it; staff, the shared token and an agent that holds the scope read all. Real app, real Postgres.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createKey } from "./keys.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

type Json = any;
const REASON = "Pia asked us to erase her file after the move to Lyon";
const COMMENT = "Pia phoned about the late parcel; she was upset";
const NOTE = "Pia says the box was crushed when it arrived";

describe("free text on customer records is personal data", () => {
  let w: OrderWorld;
  let agent: string; let scoped: string; let scopedId: string; let owner: string;
  let customerId: string; let orderNumber: number; let returnId: string;
  before(async () => {
    w = await orderWorld("piirecs");
    const o = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Olive" });
    const ag = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: o.id });
    const sc = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Scoped bot", onBehalfOf: o.id });
    [owner, agent, scoped, scopedId] = [o.key, ag.key, sc.key, sc.id];
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    orderNumber = order.number;
    const made = await w.ok("POST", "/customers", { email: "pia@example.com", firstName: "Pia" }, 201);
    customerId = made.id ?? made.customer?.id;
    const requested = await w.admin("POST", `/customers/${customerId}/privacy/data-request`, { by: "owner", reason: REASON });
    assert.ok(requested.status === 200 || requested.status === 201, JSON.stringify(requested.json));
    await w.ok("POST", `/orders/${orderNumber}/comments`, { message: COMMENT }, 201);
    const { rows } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    const asked = await w.ok("POST", `/orders/${orderNumber}/returns`, { returnLineItems: [{ lineItemId: rows[0].id, quantity: 1, returnReason: "DEFECTIVE", customerNote: NOTE }] }, 201);
    returnId = asked.return.id;
  });
  after(async () => { await w.done(); });

  const get = async (key: string, path: string) => {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, { headers: { authorization: `Bearer ${key}` } });
    assert.equal(res.status, 200, path);
    return await res.text();
  };
  const reads = (key: string) => Promise.all([`/customers/${customerId}`, `/orders/${orderNumber}/timeline`, `/returns/${returnId}`, `/orders/${orderNumber}/returns`, "/returns"].map((p) => get(key, p)));

  test("an agent without the scope reads none of the three texts, on any route that carries them", async () => {
    const all = (await reads(agent)).join("\n");
    for (const text of [REASON, COMMENT, NOTE]) assert.equal(all.includes(text), false, `leaks: ${text}`);
    const customer = JSON.parse(await get(agent, `/customers/${customerId}`));
    assert.ok(customer.privacyRequests.length >= 1, "the request itself is still listed");
    assert.equal(customer.privacyRequests[0].kind.length > 0, true);
  });

  test("the owner reads all three", async () => {
    const all = (await reads(owner)).join("\n");
    for (const text of [REASON, COMMENT, NOTE]) assert.ok(all.includes(text), text);
  });

  test("an agent that holds customer_pii reads all three", async () => {
    assert.equal((await w.admin("POST", `/keys/${scopedId}/scopes`, { scope: "customer_pii" })).status, 200);
    const all = (await reads(scoped)).join("\n");
    for (const text of [REASON, COMMENT, NOTE]) assert.ok(all.includes(text), text);
  });

  test("the comments route, which does not return the timeline's shape, hides the comment text too", async () => {
    const asAgent = JSON.parse(await get(agent, `/orders/${orderNumber}/comments`));
    assert.ok(asAgent.comments.length >= 1, "the comment is listed");
    assert.equal(JSON.stringify(asAgent).includes(COMMENT), false, "an agent without the scope reads the comment text");
    assert.ok((await get(owner, `/orders/${orderNumber}/comments`)).includes(COMMENT), "the owner reads it");
  });
});

// The sweep: every GET route the admin API registers, read by an agent without the scope and by the owner, over rows that carry a canary in each free-text column a person may fill.
// What the owner can read must not reach the agent. A route that shows a column in a shape nobody listed is found here, not by naming it.
describe("no free-text column reaches an agent without customer_pii, on any admin GET route", () => {
  let w: OrderWorld;
  let owner: string; let agent: string;
  const canaries = new Map<string, string>();
  const plant = async (table: string, column: string, where: string, params: unknown[]) => {
    const value = `CANARY[${table}.${column}]`;
    canaries.set(`${table}.${column}`, value);
    await w.t.pool.query(`update base.${table} set ${column} = $1 where ${where}`, [value, ...params]);
  };
  const ids: Record<string, string> = {};

  before(async () => {
    w = await orderWorld("piisweep");
    const o = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Olive" });
    const ag = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: o.id });
    [owner, agent] = [o.key, ag.key];
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    ids.idOrNumber = String(order.number);
    ids.orderId = order.id;
    const customer = await w.ok("POST", "/customers", { email: "sweep@example.com", firstName: "Sweep" }, 201);
    ids.customerId = customer.id ?? customer.customer?.id;
    await w.ok("POST", `/customers/${ids.customerId}/privacy/data-request`, { by: "owner", reason: "x" }, 200).catch(() => undefined);
    await w.ok("POST", `/orders/${order.number}/comments`, { message: "x" }, 201);
    const { rows: lines } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    const asked = await w.ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: lines[0].id, quantity: 1, returnReason: "DEFECTIVE", customerNote: "x" }] }, 201);
    ids.returnId = asked.return.id;
    const draft = await w.ok("POST", "/draft-orders", { email: "d@example.com", lines: [{ variantId: w.shop.B.id, quantity: 1 }] }, 201);
    ids.draftId = draft.draftOrder.id;
    await w.t.pool.query("insert into base.cm__refunds (org_id, id, order_id, amount_minor, status) values ($1, gen_random_uuid(), $2, 1, 'succeeded')", [w.shop.orgId, order.id]);
    const orgId = w.shop.orgId;
    // A resolved hold carries its resolution, time, person and note together (a check constraint).
    await w.t.pool.query("update base.cm__orders set hold_reason = 'h', hold_resolution = 'released', hold_resolved_at = now(), hold_resolved_by = 'h', hold_resolution_note = 'h' where org_id = $1 and id = $2", [orgId, order.id]);
    // hold_reason and attention_reason are composed by the checkout code from its own checks (a mismatch, a stock shortfall), never typed by a person, so they carry no canary.
    for (const col of ["note", "hold_resolution_note", "hold_resolved_by", "cancel_reserved_by"]) await plant("cm__orders", col, "org_id = $2 and id = $3", [orgId, order.id]);
    for (const col of ["message", "author"]) await plant("cm__order_comments", col, "org_id = $2 and order_id = $3", [orgId, order.id]);
    await plant("cm__refunds", "reason", "org_id = $2 and order_id = $3", [orgId, order.id]);
    for (const col of ["note", "decline_note", "requested_by"]) await plant("cm__returns", col, "org_id = $2 and order_id = $3", [orgId, order.id]);
    await plant("cm__return_lines", "customer_note", "org_id = $2", [orgId]);
    await plant("cm__customers", "note", "org_id = $2 and id = $3", [orgId, ids.customerId]);
    for (const col of ["reason", "requested_by"]) await plant("cm__privacy_requests", col, "org_id = $2 and customer_id = $3", [orgId, ids.customerId]);
    await plant("cm__draft_orders", "note", "org_id = $2 and id = $3", [orgId, ids.draftId]);
  });
  after(async () => { await w.done(); });

  const routes = () => [...new Set((w.app as any).routes.filter((r: any) => r.method === "GET" && r.path.startsWith("/admin/v1/orgs/:orgId/")).map((r: any) => r.path.replace("/admin/v1/orgs/:orgId", "")))] as string[];
  const fill = (path: string) => {
    const map: Record<string, string | undefined> = { idOrNumber: ids.idOrNumber, customerId: ids.customerId, returnId: ids.returnId, draftId: ids.draftId, id: undefined };
    let skip = false;
    const out = path.replace(/:(\w+)/g, (_m, name) => { const v = map[name]; if (v === undefined) skip = true; return v ?? ""; });
    return skip ? null : out;
  };
  const read = async (key: string, path: string) => {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, { headers: { authorization: `Bearer ${key}` } });
    return res.status === 200 ? await res.text() : "";
  };

  test("what the owner reads of a canary column, an agent without the scope does not", async () => {
    const paths = routes().map(fill).filter((p): p is string => p !== null && !p.endsWith(".csv"));
    assert.ok(paths.length > 50, `${paths.length} routes read`);
    const seenByOwner = (await Promise.all(paths.map((p) => read(owner, p)))).join("\n");
    const seenByAgent = (await Promise.all(paths.map((p) => read(agent, p)))).join("\n");
    const reached = [...canaries.values()].filter((c) => seenByOwner.includes(c));
    assert.ok(reached.length >= 6, `the sweep reaches ${reached.length} canary columns: ${reached.join(" ")}`);
    const leaked = reached.filter((c) => seenByAgent.includes(c));
    assert.deepEqual(leaked, [], "these columns reach an agent without customer_pii");
  });
});
