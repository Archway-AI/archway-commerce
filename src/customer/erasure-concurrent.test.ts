// Erasures that touch the same rows in opposite orders can deadlock. The shop advisory lock serializes them.
// Use pg_stat_activity to verify the lock wait before the second transaction proceeds.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { draft, holdRow, mk, settledOrWaiting, untilWaiting } from "./erasure-test-support.ts";

const redact = (w: OrderWorld, id: string) => w.admin("POST", `/customers/${id}/privacy/redact`, { force: true, by: "mike", reason: "test" });

describe("two erasures whose records name each other", () => {
  test("the second waits for the first, and both answer 200", async () => {
    const w = await orderWorld("b13two");
    try {
      const A = "two-a@zqr-concurrent.test", B = "two-b@zqr-concurrent.test";
      const a = await mk(w, A, "Zqra"), b = await mk(w, B, "Yqrb");
      await draft(w, "Zqrda", { customerId: a, email: B }); // A's draft carries B's address
      await draft(w, "Yqrdb", { customerId: b, email: A }); // B's draft carries A's
      // A's own create request is the first row A's erasure updates after it has locked its customer and its drafts; B's erasure does not touch it. The test holds it: A parks there.
      const { rows: [{ id: createA }] } = await w.t.pool.query("select id from base.cm__gov_requests where org_id = $1 and action = 'cm.customer.create' and outcome::text like $2", [w.shop.orgId, `%${a}%`]);
      const hold = await holdRow(w, "select 1 from base.cm__gov_requests where org_id = $1 and id = $2 for update", [w.shop.orgId, createA]);
      const erasingA = redact(w, a);
      await untilWaiting(w, 1);
      // B's erasure starts now. Before the fix it took B's customer and draft, then asked for A's draft (A holds it): B waits for A, and A, when it goes on, asks for B's draft.
      const erasingB = redact(w, b);
      await settledOrWaiting(w, erasingB, 2);
      await hold.release();
      const [ra, rb] = await Promise.all([erasingA, erasingB]);
      assert.equal(ra.status, 200, JSON.stringify(ra.json).slice(0, 300));
      assert.equal(rb.status, 200, JSON.stringify(rb.json).slice(0, 300));
      const left = (await w.t.pool.query(`select 'draft' k from base.cm__draft_orders d where org_id = $1 and to_jsonb(d)::text ilike '%zqr-concurrent.test%'
        union all select 'request' from base.cm__gov_requests where org_id = $1 and (params::text ilike '%zqr-concurrent.test%' or coalesce(outcome::text, '') ilike '%zqr-concurrent.test%')`, [w.shop.orgId])).rows;
      assert.deepEqual(left, [], "both people are erased, in the drafts and in the requests");
      assert.deepEqual(await w.violations(), []);
    } finally { await w.done(); }
  });
});
