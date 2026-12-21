// Free text staff wrote about a customer reaches an agent key only when an owner granted it the customer_pii scope. The shared
// redaction (src/governance/pii.ts) did it by field name, which missed the timeline's comment text, a fulfilment event's message and a hold's notes, and the
// free text in the parameters of a request that waits for approval. One test per kind of actor. Real app, real Postgres.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createKey } from "./keys.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

const C = { comment: "ccomment-ft-5521", ocomment: "ocomment-ft-4417", fevent: "fmsg-ft-2208", hold: "hnote-ft-9915", invite: "invitemsg-ft-7714", city: "Quilltownft" };

describe("free text reaches an agent only with customer_pii", () => {
  let w: OrderWorld;
  let keys: Record<"agent" | "pii" | "staff", string>;
  let customerId: string;
  let orderNumber: number;
  let fulfillmentId: string;
  let foId: string;
  let inviteRequestId: string;
  before(async () => {
    w = await orderWorld("mq7b6text");
    const st = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam" });
    const ag = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: st.id });
    const pii = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "PII bot", onBehalfOf: st.id });
    await w.t.pool.query("update base.cm__gov_keys set scopes = array['customer_pii'] where org_id = $1 and id = $2", [w.shop.orgId, pii.id]);
    keys = { agent: ag.key, pii: pii.key, staff: st.key };
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "ft.canary@example.test" });
    customerId = String(order.customerId);
    orderNumber = order.number;
    await w.ok("POST", `/customers/${customerId}/comments`, { message: C.comment }, 201);
    await w.ok("POST", `/orders/${orderNumber}/comments`, { message: C.ocomment }, 201);
    const [fo] = (await w.admin("GET", `/orders/${orderNumber}/fulfillment-orders`)).json.fulfillmentOrders;
    foId = fo.id;
    await w.ok("POST", `/fulfillment-orders/${fo.id}/hold`, { reason: "OTHER", reasonNotes: C.hold, handle: "ft" });
    await w.ok("POST", `/fulfillment-orders/${fo.id}/release-hold`, { handle: "ft" });
    const shipped = await w.ok("POST", `/orders/${orderNumber}/fulfillments`, {}, 201);
    fulfillmentId = String(shipped.fulfillment?.id ?? shipped.id);
    await w.ok("POST", `/fulfillments/${fulfillmentId}/events`, { status: "IN_TRANSIT", message: C.fevent, city: C.city }, 201);
    // A request that waits for a person, with free text in its parameters.
    const asked = await as(keys.agent, "POST", `/customers/${customerId}/send-invite`, { email: { subject: "Hi", customMessage: C.invite } });
    assert.equal(asked.status, 202, asked.text);
    inviteRequestId = asked.json.requestId;
  });
  after(async () => { await w.done(); });

  const as = async (key: string, method: string, path: string, body?: unknown) => {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return undefined; } })() as any };
  };
  /** Every place the free text is shown. */
  const surfaces = (key: string) => Promise.all([
    as(key, "GET", `/customers/${customerId}/timeline`),
    as(key, "GET", `/orders/${orderNumber}/comments`),
    as(key, "GET", `/fulfillments/${fulfillmentId}/events`),
    as(key, "GET", `/fulfillment-orders/${foId}`),
    as(key, "GET", "/approvals?status=all"),
    as(key, "GET", `/approvals/${inviteRequestId}`),
  ]);
  const shown = async (key: string) => (await surfaces(key)).map((r) => r.text).join("\n");

  test("an agent without customer_pii sees none of it, and everything else of the answers stays", async () => {
    const text = await shown(keys.agent);
    for (const [name, value] of Object.entries(C)) assert.ok(!text.includes(value), `${name} (${value}) reaches an agent without customer_pii`);
    const [timeline, , events] = await surfaces(keys.agent);
    assert.equal(timeline.status, 200, timeline.text);
    assert.ok(timeline.json.timeline.some((e: any) => e.kind === "comment" && e.summary === null), "the comment entry is there, without its text");
    assert.ok(events.json.events.length >= 1 && events.json.events.every((e: any) => e.message === null && e.status), "the events are there, with their status and without their message");
    const view = (await as(keys.agent, "GET", `/approvals/${inviteRequestId}`)).json.approval;
    assert.equal(view.action, "cm.customer.send_invite");
    assert.equal(view.status, "pending");
  });

  test("an agent with customer_pii, staff and the owner see all of it", async () => {
    for (const [who, text] of [["pii agent", await shown(keys.pii)], ["staff", await shown(keys.staff)], ["owner", (await Promise.all([
      w.admin("GET", `/customers/${customerId}/timeline`), w.admin("GET", `/orders/${orderNumber}/comments`), w.admin("GET", `/fulfillments/${fulfillmentId}/events`), w.admin("GET", `/fulfillment-orders/${foId}`), w.admin("GET", "/approvals?status=all"),
    ])).map((r) => JSON.stringify(r.json)).join("\n")]] as const) {
      for (const [name, value] of Object.entries(C)) assert.ok(text.includes(value), `${name} (${value}) is shown to the ${who}`);
    }
  });
});
