// PRE7 D1 HIGH 2: the amount a ready agent checkout shows is the amount charged and recorded.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { orders } from "../db/schema.ts";
import { agentHarness } from "./agent-harness.ts";
import type { Json } from "./agent-harness.ts";

const totalOf = (totals: Json[]) => totals.find((x) => x.type === "total")!.amount as number;

describe("a taxed shop: the ready total is the charged total", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => { h = await agentHarness("agtax", { taxMode: "stripe_tax" }); });
  after(async () => { await h.close(); });

  test("UCP: 20.00 + 5.00 shipping + 2.00 tax is 27.00 before completion, in the provider call and on the order", async () => {
    h.stripe.taxAmount = 200;
    const created = (await h.ucpCreate()).out;
    assert.equal(created.status, "ready_for_complete", JSON.stringify(created));
    assert.equal(totalOf(created.totals), 2700);
    assert.equal(created.totals.find((x: Json) => x.type === "tax")?.amount, 200);

    const done = (await h.ucpComplete(created.id, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01")).out;
    assert.equal(done.status, "completed", JSON.stringify(done));
    assert.equal(totalOf(done.totals), 2700);
    const call = h.stripe.paymentIntentCalls.at(-1)!;
    assert.equal(call.params.amount, 2700);
    assert.equal(call.params.currency, "cad");
    const [order] = await h.t.db.select().from(orders).where(and(eq(orders.orgId, h.shop.orgId), eq(orders.stripePaymentIntentId, call.result.id)));
    assert.equal(order.totalMinor, 2700n);
    assert.equal(order.taxMinor, 200n);
    assert.equal(order.capturedMinor, 2700n);
  });

  test("ACP: the same purchase shows 27.00 and charges 27.00", async () => {
    h.stripe.taxAmount = 200;
    const created = await h.acpCreate();
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(totalOf(created.json.totals), 2700);
    const before = h.stripe.paymentIntentCalls.length;
    const done = await h.acpComplete(created.json.id, "spt_test_acp_tax");
    assert.equal(done.json.status, "completed", JSON.stringify(done.json));
    assert.equal(h.stripe.paymentIntentCalls.length, before + 1);
    assert.equal(h.stripe.paymentIntentCalls.at(-1)!.params.amount, 2700);
    assert.equal(totalOf(done.json.totals), 2700);
  });

  test("a tax quote that moves after the agent saw the total is not charged until the agent sees the new total", async () => {
    h.stripe.taxAmount = 200;
    const created = (await h.ucpCreate()).out;
    assert.equal(totalOf(created.totals), 2700);
    h.stripe.taxAmount = 350; // the rate changed between the quote and the completion
    const calls = h.stripe.paymentIntentCalls.length;
    const refused = (await h.ucpComplete(created.id, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02")).out;
    assert.notEqual(refused.status, "completed");
    assert.equal(h.stripe.paymentIntentCalls.length, calls, "nothing is charged for an amount the agent did not see");
    assert.equal(totalOf(refused.totals), 2850, "the response carries the new total");
    assert.ok(refused.messages.some((m: Json) => m.code === "total_changed"), JSON.stringify(refused.messages));
    // Having seen it, the agent can complete at the new total.
    const done = (await h.ucpComplete(created.id, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03")).out;
    assert.equal(done.status, "completed", JSON.stringify(done));
    assert.equal(h.stripe.paymentIntentCalls.at(-1)!.params.amount, 2850);
  });
});
