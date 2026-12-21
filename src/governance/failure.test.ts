// The code and the fixed sentence a failed request keeps: specific enough to act on, never the raw message. Real error classes, a real hold, a real duplicate.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { UserError, WriteError } from "../admin/input.ts";
import { govRequests } from "../db/schema.ts";
import { HoldError } from "../orders/holds.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { RefundError } from "../orders/refund.ts";
import { failureOf, isFixedSentence } from "./failure.ts";
import { GovernanceError } from "./port.ts";

const PRIVATE = "Dana Q. Staffer";

describe("failureOf", () => {
  const cases: [string, unknown, string][] = [
    ["a refund with nothing left", new RefundError(409, "order #1001 has CAD 0 (minor units) left to refund, not 500"), "nothing_left_to_refund"],
    ["an order that is not paid", new RefundError(409, "order #1001 is pending, not paid: there is nothing to refund"), "nothing_left_to_refund"],
    ["a return refund with nothing received", new UserError(409, "nothing has been received on this return yet: refund what arrived"), "nothing_left_to_refund"],
    ["a hold that was ended", new HoldError(409, "the hold on order #1001 was already ended (released)"), "hold_already_ended"],
    ["an order that is not held", new HoldError(409, "order #1001 is not held"), "order_not_held"],
    ["a declined return", new UserError(409, "this return is declined; only a open return can be closed"), "return_state_invalid"],
    ["a duplicate", Object.assign(new Error("Failed query: insert ... params: a@b.c"), { cause: { code: "23505" } }), "INVALID"],
    ["an upstream failure", new RefundError(502, "Stripe did not confirm the refund"), "upstream_error"],
    ["an upstream failure of an admin write", new WriteError(502, "the provider said no"), "upstream_error"],
    ["a refusal with its own code", new UserError(409, "order #1001 now owes 5", { code: "TERMS_CHANGED" }), "TERMS_CHANGED"],
    ["a governance refusal", new GovernanceError(409, "already_decided", `the request is approved, not pending (${PRIVATE})`), "already_decided"],
    ["anything else", new Error(`boom ${PRIVATE}`), "internal_error"],
  ];
  for (const [name, error, code] of cases) {
    test(`${name} is code ${code} with a fixed sentence that says nothing of the data`, () => {
      const f = failureOf(error);
      assert.equal(f.code, code);
      assert.ok(isFixedSentence(f.error), f.error);
      assert.equal(f.error.includes(PRIVATE) || f.error.includes("a@b.c") || f.error.includes("1001"), false);
    });
  }
  test("each of those codes has its own sentence", () => {
    const sentences = new Map<string, string>();
    for (const [, error, code] of cases) sentences.set(code, failureOf(error).error);
    assert.equal(new Set(sentences.values()).size, sentences.size - 0, "two codes share a sentence");
  });
  test("a raw message is not a fixed sentence", () => {
    assert.equal(isFixedSentence("Failed query: insert into ..."), false);
    assert.equal(isFixedSentence(null), false);
  });
});

describe("a hold ended twice, over the real app", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("failcodes"); });
  after(async () => { await w.done(); });

  test("the 409 names no one and the stored request has the code hold_already_ended", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.t.pool.query("update base.cm__orders set hold_reason = 'a check' where org_id = $1 and id = $2", [w.shop.orgId, order.id]);
    const end = () => w.admin("POST", `/orders/${order.number}/hold`, { resolution: "released", by: PRIVATE, note: "fine" });
    assert.equal((await end()).status, 200);
    const again = await end();
    assert.equal(again.status >= 400, true, JSON.stringify(again.json));
    assert.equal(JSON.stringify(again.json).includes(PRIVATE), false, `the refusal names the person who ended the hold: ${JSON.stringify(again.json)}`);
    const rows = await w.db.select().from(govRequests).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.status, "failed")));
    assert.deepEqual(rows.map((r) => (r.outcome as { code?: string }).code), ["hold_already_ended"]);
  });
});
