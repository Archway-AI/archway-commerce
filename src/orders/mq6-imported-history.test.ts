// MQ6 merge of lanes IMP and ORD: an order imported from Shopify is history. ORD's new write paths (staged edits, the one-step
// edit, risk assessment, edit payments and refunds in legs) and AUX3's bulk tags refuse it, the same way IMP's guard refuses the older ones.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { orderEditSessions, orderRiskAssessments, orders } from "../db/schema.ts";
import { orderWorld } from "./test-support.ts";
import type { OrderWorld } from "./test-support.ts";

let w: OrderWorld;
before(async () => { w = await orderWorld("mq6imp"); });
after(async () => { await w.done(); });

describe("MQ6 IMP x ORD: the historical-order guard covers edits, risk, payments and refunds", () => {
  test("an imported order refuses edit begin, a one-step edit, a risk assessment and a refund, and nothing is written", async () => {
    const imported = await w.ok("POST", "/orders/import", {
      email: "old.buyer@example.com", sourceIdentifier: "hist-ord-1", currency: "CAD", processedAt: "2026-01-01",
      financialStatus: "PAID", totalMinor: 2000, lineItems: [{ title: "Cap", quantity: 1, priceMinor: 2000 }],
    }, 201) as { id: string };
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, imported.id)));
    assert.equal(order.source, "shopify");
    const refused = async (method: string, path: string, body: unknown) => {
      const res = await w.admin(method, path, body);
      assert.equal(res.status, 409, `${path}: ${JSON.stringify(res.json)}`);
      assert.match(JSON.stringify(res.json), /read-only/, path);
    };
    await refused("POST", `/orders/${order.number}/edit-sessions`, { by: "ann" });
    await refused("POST", `/orders/${order.number}/edits`, { by: "ann", changes: [{ op: "add", variantId: w.shop.B.id, quantity: 1 }] });
    await refused("POST", `/orders/${order.number}/risk/assess`, {});
    await refused("POST", `/orders/${order.number}/refunds`, { amountMinor: 100, reason: "test" });
    // AUX3's bulk tag editor refuses it too, as the one-order tag editor does.
    await refused("POST", "/tags/bulk", { resource: "order", ids: [order.id], addTags: ["vip"] });
    const sessions = await w.t.db.select().from(orderEditSessions).where(eq(orderEditSessions.orderId, order.id));
    const risks = await w.t.db.select().from(orderRiskAssessments).where(eq(orderRiskAssessments.orderId, order.id));
    assert.deepEqual([sessions.length, risks.length], [0, 0]);
    const [after] = await w.t.db.select().from(orders).where(eq(orders.id, order.id));
    assert.deepEqual([after.version, after.refundedMinor, after.capturedMinor, after.tags], [order.version, order.refundedMinor, order.capturedMinor, order.tags]);
  });
});
