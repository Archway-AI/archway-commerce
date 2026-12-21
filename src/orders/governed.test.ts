// The order writes go through governance like every other admin write: registered, with the right money flag and level, an executor each, and an
// agent's request waits for a person.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { govRequests } from "../db/schema.ts";
import { ACTIONS } from "../governance/actions.ts";
import type { ActionName } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { createKey } from "../governance/keys.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { orderWorld } from "./test-support.ts";
import type { OrderWorld } from "./test-support.ts";

const ORDER_ACTIONS = [
  "cm.fulfillment.create", "cm.fulfillment.update", "cm.fulfillment.cancel", "cm.order.update", "cm.order.edit", "cm.order.cancel",
  "cm.draft_order.create", "cm.draft_order.update", "cm.draft_order.delete", "cm.draft_order.complete",
] as const;

describe("order writes are governed actions", () => {
  test("each is registered, has an executor, and only completing a draft moves money (a refund stays cm.payment.refund)", () => {
    const executors = buildExecutors({});
    for (const name of ORDER_ACTIONS as readonly ActionName[]) {
      assert.ok(ACTIONS[name], name);
      assert.ok(DEFAULT_RULES[name], name);
      assert.equal(typeof executors[name], "function", name);
      // Completing a draft opens a payment link for the customer's money, so it is the one that is flagged and measured.
      assert.equal(ACTIONS[name].movesMoney, name === "cm.draft_order.complete", name);
    }
    assert.equal(ACTIONS["cm.payment.refund"].movesMoney, true);
  });

  test("the levels: shipping and tags act and notify; changing what the customer owes, cancelling, deleting or opening a payment waits for a person", () => {
    const level = (n: ActionName) => DEFAULT_RULES[n].level;
    for (const n of ["cm.order.update", "cm.fulfillment.create", "cm.fulfillment.update", "cm.fulfillment.cancel", "cm.draft_order.create", "cm.draft_order.update"] as const) assert.equal(level(n), 2, n);
    for (const n of ["cm.order.edit", "cm.order.cancel", "cm.draft_order.delete", "cm.draft_order.complete"] as const) assert.equal(level(n), 1, n);
  });

  describe("through the real app", () => {
    let w: OrderWorld;
    let agent: string;
    before(async () => {
      w = await orderWorld("ordgov");
      const staff = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Staff" });
      agent = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id })).key;
    });
    after(async () => { await w.done(); });

    test("capture and void require a person and an explicit idempotency key", async () => {
      for (const verb of ["capture", "void"] as const) {
        const path = `/orders/${crypto.randomUUID()}/${verb}`;
        assert.equal((await w.admin("POST", path, {}, agent)).status, 403);
        assert.equal((await w.admin("POST", path, {})).status, 400);
        const requests = await w.t.db.select().from(govRequests).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.action, `cm.orders.${verb}`)));
        assert.equal(requests.length, 0);
      }
    });

    test("the owner's cancel is self-approved and recorded; an agent's waits and changes nothing until a person approves", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      const waiting = await w.admin("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "bot" }, agent);
      assert.equal(waiting.status, 202);
      assert.equal(waiting.json.status, "pending_approval");
      assert.equal((await w.admin("GET", `/orders/${order.number}`)).json.order.status, "open");
      const [request] = await w.t.db.select().from(govRequests).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.action, "cm.order.cancel")));
      assert.equal(request.status, "pending");
      const approved = await w.admin("POST", `/approvals/${request.id}/approve`, {});
      assert.equal(approved.status, 200, JSON.stringify(approved.json));
      assert.equal((await w.admin("GET", `/orders/${order.number}`)).json.order.status, "cancelled");

      const second = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      await w.ok("POST", `/orders/${second.number}/cancel`, { reason: "other", restock: true, by: "mike" });
      const rows = await w.t.db.select().from(govRequests).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.action, "cm.order.cancel")));
      assert.deepEqual(rows.map((r) => r.status).sort(), ["executed", "executed"]);
      assert.ok(rows.some((r) => r.approval === "self_owner"));
    });

    test("a level-2 write by an agent runs at once and is notified", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      const res = await w.admin("PATCH", `/orders/${order.number}`, { tags: ["from-agent"] }, agent);
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.deepEqual(res.json.order.tags, ["from-agent"]);
    });

    test("a bad request is refused before governance is asked", async () => {
      const count = async () => (await w.t.db.select().from(govRequests).where(eq(govRequests.orgId, w.shop.orgId))).length;
      const before = await count();
      assert.equal((await w.admin("POST", "/draft-orders", { lines: [] })).status, 400);
      assert.equal((await w.admin("POST", "/orders/1/cancel", { reason: "boredom", restock: true, by: "m" })).status, 400);
      assert.equal(await count(), before);
    });
  });
});
