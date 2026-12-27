// Customer privacy rules for governed actions and checkout.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createKey } from "./keys.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

type Json = any;
// The checkout fixture ships to Ada Lovelace, 1 Main St, Toronto.
const SHIPPING = /Ada|Lovelace|1 Main St|M5V 1A1/;

describe("privacy", () => {
  let w: OrderWorld;
  let staff: string;
  let agent: string;
  before(async () => {
    w = await orderWorld("mq7b4priv");
    const st = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam" });
    const ag = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: st.id });
    [staff, agent] = [st.key, ag.key];
  });
  after(async () => { await w.done(); });

  const as = async (key: string, method: string, path: string, body?: unknown) => {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, type: res.headers.get("content-type") ?? "", json: (() => { try { return JSON.parse(text); } catch { return undefined; } })() as Json };
  };
  const customer = async (body: Record<string, unknown>) => {
    const made = await w.ok("POST", "/customers", body, 201);
    return String(made.customer?.id ?? made.id);
  };

  test("P2-1: an agent without customer_pii cannot print packing slips; staff can", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    for (const path of [`/orders/${order.number}/packing-slip.html`, `/packing-slips/print?orders=${order.number}`]) {
      const person = await as(staff, "GET", path);
      assert.equal(person.status, 200, path);
      assert.match(person.type, /text\/html/);
      assert.match(person.text, SHIPPING, "staff print the name and address");
      const bot = await as(agent, "GET", path);
      assert.doesNotMatch(bot.text, SHIPPING, `${path} leaks to the agent`);
      assert.equal(bot.status, 403, path);
      assert.match(bot.json.error, /customer_pii/);
    }
  });

  test("P2-2: the merge preview gives an agent without customer_pii no phone number and no display name", async () => {
    const one = await customer({ email: "grace@example.com", firstName: "Grace", lastName: "Hopper", phone: "+14155550181" });
    const two = await customer({ email: "g.hopper@example.com", phone: "+14155550182" });
    const path = `/customers/merge-preview?customerOneId=${one}&customerTwoId=${two}`;
    const person = await as(staff, "GET", path);
    assert.equal(person.status, 200, person.text);
    assert.ok(person.json.defaultFields.phoneNumber && person.json.defaultFields.displayName, "staff see both");
    const bot = await as(agent, "GET", path);
    assert.equal(bot.status, 200, bot.text);
    assert.doesNotMatch(bot.text, /Grace|Hopper|415555018|example\.com/, "the preview names no one");
    assert.equal(bot.json.defaultFields.phoneNumber, null);
    assert.equal(bot.json.alternateFields.phoneNumber, null);
    assert.equal(bot.json.defaultFields.displayName, null);
  });

  test("P2-3: erasure removes the address from fulfilment-order events and the parameters of requests keyed by customerId", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "erase.me@example.com" });
    assert.ok(order.customerId, "the checkout made a customer");
    const [fo] = (await w.admin("GET", `/orders/${order.number}/fulfillment-orders`)).json.fulfillmentOrders;
    await w.ok("POST", `/fulfillment-orders/${fo.id}/hold`, { reason: "OTHER", handle: "erase" });
    await w.ok("POST", `/fulfillment-orders/${fo.id}/release-hold`, { handle: "erase" });
    await w.ok("POST", `/customers/${order.customerId}/addresses`, { address: { firstName: "Ada", lastName: "Lovelace", address1: "1 Main St", city: "Toronto", provinceCode: "ON", zip: "M5V 1A1", countryCode: "CA" } }, 201);
    const foEvents = async () => (await w.t.pool.query("select topic, payload::text as p from base.cm__outbox where org_id = $1 and topic like 'fulfillment_orders/%' and payload #>> '{fulfillment_order,order_id}' = $2", [w.shop.orgId, String(order.legacyId)])).rows;
    const requests = async () => (await w.t.pool.query("select action, params::text as p from base.cm__gov_requests where org_id = $1 and params ->> 'customerId' = $2", [w.shop.orgId, order.customerId])).rows;
    assert.ok((await foEvents()).length >= 2 && (await foEvents()).some((e) => SHIPPING.test(e.p)), "the events carry the address before erasure");
    assert.ok((await requests()).some((r) => SHIPPING.test(r.p)), "the address request carries it before erasure");

    await w.ok("POST", `/customers/${order.customerId}/privacy/redact`, { by: "mike", force: true });

    for (const e of await foEvents()) assert.doesNotMatch(e.p, SHIPPING, `${e.topic} keeps the address`);
    assert.ok((await foEvents()).length >= 2, "the events stay, without the address");
    for (const r of await requests()) assert.doesNotMatch(r.p, SHIPPING, `${r.action} keeps personal data`);
  });

  test("P2-4: a merge keeps the removed customer's later SMS opt-out; the kept customer's later decision wins over an older one", async () => {
    const sms = (id: string, state: string, at: string) => w.ok("PUT", `/customers/${id}/sms-marketing-consent`, { smsMarketingConsent: { marketingState: state, marketingOptInLevel: "SINGLE_OPT_IN", consentUpdatedAt: at } });
    const smsState = async (id: string) => (await w.admin("GET", `/customers/${id}`)).json.smsMarketingConsent.marketingState;

    const kept = await customer({ email: "kept1@example.com", phone: "+14155550191" });
    const removed = await customer({ email: "removed1@example.com", phone: "+14155550191" });
    await sms(kept, "SUBSCRIBED", "2026-11-01T00:00:00Z");
    await sms(removed, "SUBSCRIBED", "2026-10-01T00:00:00Z");
    await sms(removed, "UNSUBSCRIBED", "2026-11-20T00:00:00Z");
    const merged = await w.ok("POST", "/customers/merge", { customerOneId: kept, customerTwoId: removed, overrideFields: { customerIdOfEmailToKeep: kept } });
    const keptId = String(merged.resultingCustomerId ?? kept);
    assert.equal(keptId, kept);
    assert.equal(await smsState(kept), "UNSUBSCRIBED", "the later STOP from the removed customer is not lost");
    const said = (await w.events("customers/sms_marketing_consent_update")).at(-1)!;
    assert.deepEqual([said.marketing_consent.channel, said.marketing_consent.state, said.marketing_consent.consented_at], ["sms", "unsubscribed", "2026-11-20T00:00:00.000Z"], "webhook subscribers hear of it");

    const kept2 = await customer({ email: "kept2@example.com", phone: "+14155550192" });
    const removed2 = await customer({ email: "removed2@example.com", phone: "+14155550192" });
    await sms(removed2, "SUBSCRIBED", "2026-10-01T00:00:00Z");
    await sms(removed2, "UNSUBSCRIBED", "2026-10-15T00:00:00Z");
    await sms(kept2, "SUBSCRIBED", "2026-11-01T00:00:00Z");
    await w.ok("POST", "/customers/merge", { customerOneId: kept2, customerTwoId: removed2, overrideFields: { customerIdOfEmailToKeep: kept2 } });
    assert.equal(await smsState(kept2), "SUBSCRIBED", "an opt-out older than the kept customer's own opt-in does not undo it");
  });
});
