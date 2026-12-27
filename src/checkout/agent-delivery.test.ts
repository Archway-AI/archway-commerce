import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { withTx } from "../db/client.ts";
import { carts, discountCodes, orders, shippingRates, shippingZones } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { installFunctionInput } from "../functions/admin-input.ts";
import { createDeliveryCustomization } from "../functions/delivery-customizations.ts";
import { shutdownFunctionHost } from "../functions/host.ts";
import { installFunction } from "../functions/store.ts";
import { DELIVERY_OPTIONS_TRANSFORM_TARGET } from "../functions/targets.ts";
import { branchWasm } from "../functions/test-support.ts";
import { agentHarness, type Json } from "./agent-harness.ts";

after(shutdownFunctionHost);

const choose = (option_id: string) => ({ selected_fulfillment_options: [{ type: "shipping", option_id }] });
const total = (session: Json) => session.totals.find((x: Json) => x.type === "total").amount;

async function fixture(t: TestContext, taxMode: "none" | "stripe_tax" = "none") {
  const h = await agentHarness("agentdelivery", { taxMode });
  t.after(async () => { await settleBackgroundEmails(); await h.close(); });
  const db = h.t.db;
  const orgId = h.shop.orgId;
  const zoneId = randomUUIDv7();
  const ground = randomUUIDv7();
  const express = randomUUIDv7();
  await db.insert(shippingZones).values({ id: zoneId, orgId, countries: ["CA"], name: "Canada" });
  await db.insert(shippingRates).values([
    { id: ground, orgId, zoneId, name: "Ground", amountMinor: 400n, position: 0, kind: "flat" },
    { id: express, orgId, zoneId, name: "Express", amountMinor: 2000n, position: 1, kind: "flat" },
  ]);
  await db.insert(discountCodes).values([
    { orgId, id: randomUUIDv7(), code: "SAVE7", kind: "fixed_amount", amountOffMinor: 700n, currency: "CAD", combinesWithShipping: false },
    { orgId, id: randomUUIDv7(), code: "SHIP", kind: "free_shipping", class: "shipping", combinesWithOrder: false },
  ]);
  return { ...h, db, orgId, ground, express };
}

test("an agent's express selection switches the winning discount for the quote and the first payment", async t => {
  const { acp, acpCreate, acpComplete, express, ground, db, orgId, stripe } = await fixture(t);
  const created = await acpCreate({ discounts: { codes: ["SAVE7", "SHIP"] } }, 5);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(total(created.json), 9700);
  const path = `/api/acp/checkout_sessions/${created.json.id}`;
  await db.update(carts).set({ selectedDeliveryOptions: { shipping: ground } }).where(eq(carts.orgId, orgId));
  const updated = await acp("POST", path, choose(express));
  assert.equal(updated.status, 200, JSON.stringify(updated.json));
  assert.equal(total(updated.json), 10000);
  const read = await acp("GET", path);
  assert.equal(read.json.selected_fulfillment_options[0].option_id, express);
  assert.equal(total(read.json), 10000);
  const [cart] = await db.select().from(carts).where(eq(carts.orgId, orgId));
  assert.deepEqual(cart.selectedDeliveryOptions, { shipping: ground });
  const paid = await acpComplete(created.json.id, "spt_test_agent_delivery");
  assert.equal(paid.json.status, "completed", JSON.stringify(paid.json));
  assert.equal(stripe.paymentIntentCalls.length, 1);
  assert.equal(stripe.paymentIntentCalls[0].params.amount, 10000);
  const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));
  assert.equal(order.shippingMinor, 0n);
  assert.equal(order.totalMinor, 10000n);
});

test("agent creation and cart edits price the chosen rate before sending lines and shipping for tax", async t => {
  const { acp, acpCreate, acpComplete, express, stripe } = await fixture(t, "stripe_tax");
  stripe.taxRateBps = 1000;
  const created = await acpCreate({ ...choose(express), discounts: { codes: ["SAVE7", "SHIP"] } }, 5);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(total(created.json), 11000);
  assert.equal(stripe.taxCalls.at(-1)?.line_items?.[0].amount, 10000);
  assert.equal(stripe.taxCalls.at(-1)?.shipping_cost?.amount ?? 0, 0);
  const edited = await acp("POST", `/api/acp/checkout_sessions/${created.json.id}`, { discounts: { codes: ["SAVE7"] } });
  assert.equal(total(edited.json), 12430);
  assert.equal(stripe.taxCalls.at(-1)?.line_items?.[0].amount, 9300);
  assert.equal(stripe.taxCalls.at(-1)?.shipping_cost?.amount, 2000);
  const paid = await acpComplete(created.json.id, "spt_test_agent_delivery_tax");
  assert.equal(paid.json.status, "completed", JSON.stringify(paid.json));
  assert.equal(stripe.paymentIntentCalls[0].params.amount, 12430);
});

test("the delivery Function sees an agent choice and the final quote never restores a hidden rate", async t => {
  const { acp, acpCreate, acpComplete, express, ground, db, orgId, stripe } = await fixture(t);
  const wasm = branchWasm({
    needle: express,
    then: { operations: [{ deliveryOptionHide: { deliveryOptionHandle: express } }] },
    otherwise: { operations: [] },
  });
  await withTx(db, async tx => {
    const scopes = ["write_delivery_customizations"];
    const app = await createApp(tx, orgId, { title: "Shipping", kind: "custom", scopes }, "owner");
    const { installation } = await installApp(tx, orgId, app.id, scopes, { display: "owner", keyId: null }, { merge: false });
    const fn = await installFunction(tx, orgId, installFunctionInput({
      appId: app.id, handle: "agent-delivery", title: "Hide express", target: DELIVERY_OPTIONS_TRANSFORM_TARGET,
      inputQuery: "query { cart { deliveryGroups { selectedDeliveryOption { handle } } } }",
      wasmBase64: Buffer.from(wasm).toString("base64"),
    }));
    await createDeliveryCustomization(tx, orgId, { appId: app.id, installationId: installation.id }, {
      title: "Hide express", enabled: true, functionHandle: fn.handle, functionId: fn.id, functionVersion: fn.version,
    });
  });
  const created = await acpCreate({ discounts: { codes: ["SAVE7", "SHIP"] } }, 5);
  assert.equal(created.json.fulfillment_options.length, 2);
  const path = `/api/acp/checkout_sessions/${created.json.id}`;
  for (const session of [await acp("POST", path, choose(express)), await acp("GET", path)]) {
    assert.deepEqual(session.json.fulfillment_options.map((option: Json) => option.id), [ground]);
    assert.equal(session.json.selected_fulfillment_options[0].option_id, ground);
    assert.equal(total(session.json), 9700);
  }
  const paid = await acpComplete(created.json.id, "spt_test_agent_hidden_delivery");
  assert.equal(paid.json.status, "completed", JSON.stringify(paid.json));
  assert.equal(stripe.paymentIntentCalls[0].params.amount, 9700);
});
