// Erasure finds a person's copies by what was recorded when each row was written, not by what the customer
// is called today, and nothing personal leaves afterwards through an outward channel. The world has webhook subscriptions, a Base outcome queue, a customer
// whose email changed, a customer merged into another, a customer with no orders, and drafts made with an email and no customer id. After the erasure the
// deliveries are RUN (every webhook retry, the Base outcome queue) and what they send is searched for the canaries; then every text and jsonb column of every table is.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { EVENT_CATALOGUE } from "../events/catalogue.ts";
import { SHOPIFY_ENUM } from "../events/shopify/topics.ts";
import { deliverWebhooks } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { createKey } from "../governance/keys.ts";
import { insertRequest } from "../governance/ledger.ts";
import { deliverDue, reportOutcome } from "../governance/outcome-outbox.ts";
import { withTx } from "../db/client.ts";
import { orderWorld } from "../orders/test-support.ts";
import { redactCustomer } from "./privacy.ts";
import type { OrderWorld } from "../orders/test-support.ts";

const F = {
  oldEmail: "zqfold.canary@example.test", newEmail: "zqfnew.canary@example.test", first: "Zorblaxfff", last: "Quillfeatherfff", phone: "+14155550191", note: "cnote-fff-7731",
  tag: "tag-fff-1102", street: "71 Quillfff Wharf", draftNote: "dnote-fff-3302", draftStreet: "73 Quillfff Draft Rd", draftLine: "dline-fff-4410", returnNote: "rnote-fff-5521",
  refund: "refundwhy-fff-6603", giftNote: "giftnote-fff-8841", approve: "approvenote-fff-9915", orderNote: "onote-fff-3319", outcome: "outcomedetail-fff-2208", heldRefund: "heldrefundwhy-fff-4417", heldHold: "heldholdnote-fff-5528",
};
const M = { email: "zqmerged.canary@example.test", first: "Mergedmmm", last: "Quillbirdmmm", phone: "+14155550192", note: "cnote-mmm-8842" };
const E = { email: "zqnoorders.canary@example.test", first: "Noordersee", note: "cnote-eee-1357", draftNote: "dnote-eee-2468", draftStreet: "75 Quilleee Row", draftLine: "dline-eee-5512" };
const TOKENS = [...Object.values(F), ...Object.values(M), ...Object.values(E), "Lovelace", "1 Main St", "M5V 1A1"];

const config: EventsConfig = { key: "test-webhook-key-not-a-secret", allowInsecure: false, inline: false };
const enumOf = new Map(SHOPIFY_ENUM.map(([value, topic]) => [topic, value]));

describe("erasure by recorded subject, and nothing personal leaves after it", () => {
  let w: OrderWorld;
  let ownerKey: string;
  before(async () => {
    w = await orderWorld("b7outward", { events: config });
    ownerKey = (await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Olive Owner" })).key;
  });
  after(async () => { await w.done(); });

  async function survivors(tokens: string[]): Promise<string[]> {
    const { rows: cols } = await w.t.pool.query(`
      select c.table_schema, c.table_name, c.column_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name)
      where t.table_type = 'BASE TABLE' and c.table_schema not in ('pg_catalog', 'information_schema')
        and (c.data_type in ('text', 'character varying', 'character', 'jsonb', 'json') or (c.data_type = 'ARRAY' and c.udt_name in ('_text', '_varchar', '_jsonb')))
      order by 1, 2, 3`);
    const hits: string[] = [];
    for (const { table_schema: s, table_name: t, column_name: col } of cols) {
      const found = await w.t.pool.query(`select distinct tok from unnest($1::text[]) tok where exists (select 1 from "${s}"."${t}" where "${col}"::text ilike '%' || replace(replace(tok, '\\', '\\\\'), '%', '\\%') || '%')`, [tokens]);
      for (const r of found.rows) {
        const topics = t === "cm__outbox" && col === "payload" ? (await w.t.pool.query(`select distinct topic from "${s}"."${t}" where "${col}"::text ilike '%' || $1 || '%'`, [r.tok])).rows.map((x) => x.topic).join(",") : "";
        hits.push(`${s}.${t}.${col}: ${r.tok}${topics ? ` [${topics}]` : ""}`);
      }
    }
    return hits;
  }
  const has = (hits: string[], token: string) => hits.some((h) => h.includes(`: ${token}`));

  /** Every webhook delivery that is due now or later, run until nothing is left; what a receiver would be sent. */
  async function sentToReceivers(): Promise<string[]> {
    const sent: string[] = [];
    const fetch = (async (url: string, init: RequestInit) => { sent.push(`${url}\n${JSON.stringify([...new Headers(init.headers)])}\n${String(init.body)}`); return new Response(null, { status: 200 }); }) as unknown as typeof globalThis.fetch;
    for (let round = 0; round < 4; round++) {
      await w.t.pool.query("update base.cm__webhook_deliveries set next_attempt_at = now() - interval '1 minute' where delivered_at is null and suppressed_at is null");
      const r = await deliverWebhooks(w.t.db, config, { fetch, now: new Date(Date.now() + 86_400_000 * (round + 1)) });
      if (!r.claimed) break;
    }
    return sent;
  }

  test("a world with subscriptions, an old email, a merge, a Base outcome queue and drafts: erase, run every delivery, and nothing personal is sent or kept", async () => {
    // A subscription to every topic a shop may subscribe to, so every event the world writes has a delivery.
    let subscribed = 0;
    for (const [i, topic] of Object.keys(EVENT_CATALOGUE).entries()) {
      const res = await w.admin("POST", "/webhooks", { topic: enumOf.get(topic) ?? topic, webhookSubscription: { callbackUrl: `https://hooks.example.com/b7/${i}` } });
      if (res.status === 201) subscribed++;
    }
    assert.ok(subscribed >= 50, `subscribed to ${subscribed} topics`);

    // F: made by a request under an old email, with a phone, a note and a tag; its email changes afterwards.
    const made = await w.ok("POST", "/customers", { email: F.oldEmail, firstName: F.first, lastName: F.last, phone: F.phone, note: F.note, tags: [F.tag] }, 201);
    const fId = String(made.customer?.id ?? made.id);
    const draftOld = await w.ok("POST", "/draft-orders", { email: F.oldEmail, note: F.draftNote, shippingAddress: { address1: F.draftStreet, city: "Toronto", countryCode: "CA", zip: "M5V 1A1", firstName: F.first, lastName: F.last },
      lines: [{ title: F.draftLine, quantity: 1, priceMinor: 1500 }, { variantId: w.shop.B.id, quantity: 1 }] }, 201);
    await w.t.pool.query("update base.cm__draft_orders set customer_id = null where org_id = $1 and id = $2", [w.shop.orgId, draftOld.draftOrder.id]);
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: F.oldEmail });
    assert.equal(String(order.customerId), fId, "the order is the customer's");
    await w.ok("PATCH", `/orders/${order.number}`, { note: F.orderNote });
    const [fo] = (await w.admin("GET", `/orders/${order.number}/fulfillment-orders`)).json.fulfillmentOrders;
    const lineId = fo.lineItems[0].orderLineId;
    const shipped = await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    await w.ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: lineId, quantity: 1, returnReason: "SIZE_TOO_LARGE", customerNote: F.returnNote }] }, 201);
    await w.ok("POST", `/orders/${order.number}/refunds`, { amountMinor: 100, reason: F.refund }, 201);
    const got = (await w.admin("GET", `/customers/${fId}`)).json;
    await w.ok("PATCH", `/customers/${fId}`, { expectedVersion: got.version, email: F.newEmail });
    await w.ok("POST", "/gift-cards", { initialValue: "10.00", note: F.giftNote, recipientAttributes: { id: fId } }, 201);
    // The approver's words: an agent asks for a large credit for F, the owner approves with a note.
    const st = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam" });
    const agent = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: st.id });
    const asked = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/customers/${fId}/store-credit/credit`, { method: "POST", headers: { authorization: `Bearer ${agent.key}`, "content-type": "application/json" }, body: JSON.stringify({ creditAmount: { amount: "80.00" }, reason: "goodwill" }) });
    assert.equal(asked.status, 202);
    await w.ok("POST", `/approvals/${(await asked.json() as any).requestId}/approve`, { note: F.approve });

    // A request an agent makes, held for approval, that names the order by its NUMBER (`idOrNumber`) and carries free text: it is recorded as F's from the order.
    const heldRefund = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.number}/cancel`, { method: "POST", headers: { authorization: `Bearer ${agent.key}`, "content-type": "application/json" }, body: JSON.stringify({ by: "Bot", reason: "other", note: F.heldRefund, restock: false }) });
    assert.equal(heldRefund.status, 202, await heldRefund.clone().text());
    const heldId = ((await heldRefund.json()) as { requestId: string }).requestId;
    assert.ok((await w.t.pool.query("select subject_customer_ids @> array[$2::uuid] as ok from base.cm__gov_requests where org_id = $1 and id = $3", [w.shop.orgId, fId, heldId])).rows[0].ok, "the held request is recorded as the customer's");

    // A hold on F's fulfilment order, held for approval: it names the fulfilment order by id, not the customer or the order, and carries free text. The trigger resolves it to the order's customer.
    const order2 = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: F.newEmail });
    const [fo2] = (await w.admin("GET", `/orders/${order2.number}/fulfillment-orders`)).json.fulfillmentOrders;
    const heldHold = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/fulfillment-orders/${fo2.id}/hold`, { method: "POST", headers: { authorization: `Bearer ${agent.key}`, "content-type": "application/json" }, body: JSON.stringify({ reason: "OTHER", reasonNotes: F.heldHold, handle: "h9" }) });
    assert.equal(heldHold.status, 200, await heldHold.clone().text());
    const holdRow = (await w.t.pool.query("select subject_customer_ids @> array[$2::uuid] as ok from base.cm__gov_requests where org_id = $1 and params::text like '%' || $3 || '%' and action like '%hold%'", [w.shop.orgId, fId, fo2.id])).rows;
    assert.ok(holdRow.length > 0 && holdRow.every((r) => r.ok), "a request that names the fulfilment order is recorded as the order's customer's");

    // M: another customer, merged into F.
    const m = await w.ok("POST", "/customers", { email: M.email, firstName: M.first, lastName: M.last, phone: M.phone, note: M.note }, 201);
    const mId = String(m.customer?.id ?? m.id);
    const merged = await w.admin("POST", "/customers/merge", { customerOneId: fId, customerTwoId: mId, overrideFields: { customerIdOfEmailToKeep: fId, customerIdOfFirstNameToKeep: fId, customerIdOfLastNameToKeep: fId, customerIdOfPhoneNumberToKeep: fId, note: F.note } });
    assert.equal(merged.status, 200, JSON.stringify(merged.json));

    // E: a customer with no orders, and a draft made with their email and no customer id.
    const e = await w.ok("POST", "/customers", { email: E.email, firstName: E.first, note: E.note }, 201);
    const eId = String(e.customer?.id ?? e.id);
    const draftE = await w.ok("POST", "/draft-orders", { email: E.email, note: E.draftNote, shippingAddress: { address1: E.draftStreet, city: "Toronto", countryCode: "CA", zip: "M5V 1A1" },
      lines: [{ title: E.draftLine, quantity: 1, priceMinor: 900 }] }, 201);
    await w.t.pool.query("update base.cm__draft_orders set customer_id = null where org_id = $1 and id = $2", [w.shop.orgId, draftE.draftOrder.id]);
    await w.ok("PATCH", `/draft-orders/${draftE.draftOrder.id}`, { expectedVersion: draftE.draftOrder.version, note: E.draftNote });

    // The deliveries are tried once and fail, so their bodies are rendered and kept; one more event is written after that and not tried at all.
    const fail = (async () => new Response("no", { status: 503 })) as unknown as typeof globalThis.fetch;
    await deliverWebhooks(w.t.db, config, { fetch: fail });
    await w.ok("PATCH", `/draft-orders/${draftOld.draftOrder.id}`, { expectedVersion: draftOld.draftOrder.version, note: F.draftNote });

    // Base's outcome queue: a request about F, whose answer waits to be told to Base.
    const queued = await insertRequest(w.t.db, "base", {
      orgId: w.shop.orgId, action: "cm.customer.update", params: { customerId: fId, note: F.note }, paramsSha256: randomUUID(), movesMoney: false, level: 1,
      requester: { kind: "person", id: randomUUID(), display: "S", role: "staff", orgId: w.shop.orgId }, idempotencyKey: randomUUID(), status: "approved", executor: "commerce",
      approval: "policy", reason: "r", baseRequestId: `breq_${randomUUID()}`, now: new Date(),
    });
    await w.t.pool.query("update base.cm__gov_requests set executor = 'base' where org_id = $1 and id = $2", [w.shop.orgId, queued.id]);
    await reportOutcome(w.t.db, { orgId: w.shop.orgId, requestId: queued.id }, { ok: true, detail: { status: 200, body: { customer: { email: F.newEmail, note: F.outcome } } } },
      async () => ({ kind: "unavailable", code: "down", message: "Base was down" }), () => new Date(), 1000);
    const queuedRow = (await w.t.pool.query("select outcome from base.cm__gov_outcome_outbox where org_id = $1 and request_id = $2", [w.shop.orgId, queued.id])).rows[0];
    assert.ok(JSON.stringify(queuedRow.outcome).includes(F.outcome), "the outcome waits in the queue with the answer in it");
    // Base holding a request pauses local writes (cm.approval.close ends it); the queue row stays, as it would for a request settled in Base meanwhile.
    await w.t.pool.query("update base.cm__gov_requests set status = 'closed' where org_id = $1 and id = $2", [w.shop.orgId, queued.id]);

    // What the data is, before the erasure: every canary can be found, so an empty result after means something.
    const planted = await survivors(TOKENS);
    for (const token of [F.oldEmail, F.first, F.draftNote, F.draftLine, F.returnNote, F.refund, F.giftNote, F.approve, M.email, M.first, E.draftNote, E.draftLine, F.outcome]) assert.ok(has(planted, token), `${token} is planted and found`);

    // In Base mode the route runs this same service once Base has decided; standalone mode refuses the route while Base holds a request, so the service is called as the route does.
    for (const id of [fId, eId]) {
      const done = await withTx(w.t.db, (tx) => redactCustomer(tx, w.shop.orgId, id, { by: "mike", reason: "erasure test" }, true, new Date()));
      assert.equal(done.redacted, true);
    }

    // Run the deliveries: every webhook retry and the Base outcome queue. Nothing personal may leave.
    const sent = (await sentToReceivers()).join("\n").toLowerCase();
    for (const token of TOKENS) assert.ok(!sent.includes(token.toLowerCase()), `a webhook delivery sent ${token} after the erasure`);
    const toBase: string[] = [];
    await deliverDue(w.t.db, async (baseRequestId, outcome) => { toBase.push(JSON.stringify([baseRequestId, outcome])); return null; }, () => new Date(Date.now() + 3_600_000), { orgId: w.shop.orgId });
    assert.ok(toBase.length >= 1, "the queued outcome was delivered");
    for (const token of TOKENS) assert.ok(!toBase.join("\n").toLowerCase().includes(token.toLowerCase()), `Base was told ${token} after the erasure`);
    assert.ok(toBase.join("\n").includes('"ok":true'), "Base still hears that it worked");

    const left = await survivors(TOKENS);
    assert.deepEqual(left, [], `personal data survives erasure in:\n${left.join("\n")}`);
    // What the books need stays.
    assert.ok((await w.t.pool.query("select 1 from base.cm__orders where org_id = $1 and total_minor > 0", [w.shop.orgId])).rowCount! >= 1);
    assert.equal((await w.t.pool.query("select 1 from base.cm__gov_requests where org_id = $1 and params_sha256 is null", [w.shop.orgId])).rowCount, 0);
    assert.ok((await w.t.pool.query("select 1 from base.cm__draft_orders where org_id = $1 and total_minor > 0", [w.shop.orgId])).rowCount! >= 2, "the drafts keep their amounts");
    void ownerKey; void shipped;
  });
});
