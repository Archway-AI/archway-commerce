// One rule at every door. Settings > Checkout shipping phone REQUIRED took any text from an agent as the phone, where the
// checkout page asks Stripe for a real one and the optional field takes only a phone (at least 7 digits; consent.ts isPhone). An agent's phone,
// on the buyer or on the delivery address, is held to the same rule on UCP and ACP, and so is a phone an admin writes on a draft order's address.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { checkoutSettings } from "../db/schema.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { agentHarness, UCP_ADDRESS, ACP_ADDRESS } from "./agent-harness.ts";
import type { Json } from "./agent-harness.ts";

const NOT_PHONES = ["x", "call me", "12345", "+1 (55)"];

describe("a required shipping phone is a phone, from every agent protocol", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => {
    h = await agentHarness("f3phone");
    await h.t.db.insert(checkoutSettings).values({ orgId: h.shop.orgId, shippingPhone: "REQUIRED" });
  });
  after(async () => { await h.close(); });

  test("UCP: a buyer or destination phone that is not a phone is refused, and nothing is charged", async () => {
    for (const bad of NOT_PHONES) {
      const calls = h.stripe.paymentIntentCalls.length;
      for (const extra of [
        { buyer: { email: "ada@example.com", first_name: "Ada", last_name: "Lovelace", phone_number: bad } },
        { fulfillment: { methods: [{ type: "shipping", destinations: [{ ...UCP_ADDRESS, phone_number: bad }], selected_destination_id: "dest_1" }] } },
      ]) {
        const created = await h.ucpCreate(extra);
        const out = created.out as Json;
        const refused = out.messages?.some((m: Json) => m.type === "error" && /phone/i.test(`${m.path ?? ""} ${m.content ?? ""}`));
        assert.ok(refused, `${bad}: ${JSON.stringify(out)}`);
        assert.notEqual(out.status, "ready_for_complete", `${bad}: ${JSON.stringify(out)}`);
        if (out.id) {
          const done = await h.ucpComplete(out.id, crypto.randomUUID());
          assert.notEqual(done.out?.status, "completed", `${bad}: ${JSON.stringify(done.json)}`);
        }
      }
      assert.equal(h.stripe.paymentIntentCalls.length, calls, `${bad}: nothing is charged`);
    }
  });

  test("ACP: a buyer or delivery phone that is not a phone is refused, and nothing is charged", async () => {
    for (const bad of NOT_PHONES) {
      const calls = h.stripe.paymentIntentCalls.length;
      for (const extra of [
        { buyer: { email: "ada@example.com", first_name: "Ada", last_name: "Lovelace", phone_number: bad } },
        { fulfillment_details: { name: "Ada Lovelace", address: ACP_ADDRESS, phone_number: bad } },
      ]) {
        const created = await h.acpCreate(extra);
        if (created.status === 201) {
          assert.notEqual(created.json.status, "ready_for_payment", `${bad}: ${JSON.stringify(created.json)}`);
          const done = await h.acpComplete(created.json.id, `spt_${crypto.randomUUID()}`);
          assert.notEqual(done.status, 200, `${bad}: ${JSON.stringify(done.json)}`);
        } else {
          assert.equal(created.status, 400, `${bad}: ${JSON.stringify(created.json)}`);
          assert.match(JSON.stringify(created.json), /phone/i);
        }
      }
      assert.equal(h.stripe.paymentIntentCalls.length, calls, `${bad}: nothing is charged`);
    }
  });
});

describe("an admin's draft order address takes only a phone", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("f3phonedraft"); });
  after(async () => { await w.done(); });

  test("a draft order's shipping or billing phone that is not a phone is refused; a phone is kept", async () => {
    const lines = [{ variantId: w.shop.B.id, quantity: 1 }];
    for (const bad of NOT_PHONES) {
      for (const field of ["shippingAddress", "billingAddress"]) {
        const res = await w.admin("POST", "/draft-orders", { email: "ada@example.com", lines, [field]: { address1: "1 Main St", city: "Toronto", countryCode: "CA", zip: "M5V 1A1", phone: bad } });
        assert.equal(res.status, 400, `${field} ${bad}: ${JSON.stringify(res.json)}`);
        assert.match(JSON.stringify(res.json), /phone/i);
      }
    }
    const ok = await w.admin("POST", "/draft-orders", { email: "ada@example.com", lines, shippingAddress: { address1: "1 Main St", city: "Toronto", countryCode: "CA", zip: "M5V 1A1", phone: "+1 (416) 555-0123" } });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
  });
});
