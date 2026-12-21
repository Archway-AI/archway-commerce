import assert from "node:assert/strict";
import { test } from "node:test";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { accessForKey } from "../governance/keys.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { ADMIN_TOKEN, orderWorld } from "./test-support.ts";

test("an integration-branch refund keeps its approved amount, lines and receipt across the upgrade", async () => {
  const w = await orderWorld("oldlines");
  try {
    const { actor } = (await accessForKey(w.db, w.shop.orgId, ADMIN_TOKEN))!;
    const governance = standaloneGovernance(w.db);
    for (const includeLine of [true, false]) {
      const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
      const path = `/orders/${order.number}`;
      const detail = await w.ok("GET", path, undefined);
      const lineItems = includeLine ? [{ lineItemId: detail.lines[0].id, quantity: 1 }] : [];
      const body = { amountMinor: 550, reason: "Order adjustment", refundLineItems: lineItems };
      const key = `legacy-${order.number}`;
      const original = await governance.submit({
        action: "cm.payment.refund", actor, idempotencyKey: key,
        params: { idOrNumber: String(order.number), amountMinor: body.amountMinor, reason: body.reason, lineItems },
      });
      assert.equal(original.status, "approved");
      const submit = (value: typeof body) => w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}/refunds`, {
        method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "idempotency-key": key, "content-type": "application/json" },
        body: JSON.stringify(value),
      });
      assert.equal((await submit({ ...body, amountMinor: 551 })).status, 409);
      if (includeLine) assert.equal((await submit({ ...body, refundLineItems: [] })).status, 409);
      const executed = await submit(body);
      assert.equal(executed.status, 201);
      assert.equal(executed.headers.get("x-governance-request"), original.id);
      const receipt = await executed.json();
      assert.equal(receipt.refund.amountMinor, 550);
      const persisted = await w.t.pool.query(
        "select order_line_id, quantity, amount_minor from base.cm__refund_lines where org_id = $1 and order_id = $2",
        [w.shop.orgId, order.id],
      );
      assert.deepEqual(persisted.rows, includeLine ? [{ order_line_id: detail.lines[0].id, quantity: 1, amount_minor: "550" }] : []);
      const calls = w.stripe.refundCalls.length;
      const replay = await submit(body);
      assert.equal(replay.status, 201);
      assert.equal(replay.headers.get("x-governance-request"), original.id);
      assert.deepEqual(await replay.json(), receipt);
      assert.equal(w.stripe.refundCalls.length, calls);
    }
  } finally {
    await settleBackgroundEmails();
    await w.done();
  }
});
