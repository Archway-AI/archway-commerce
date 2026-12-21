// An import with liveEvents: true sends the order's events as m1/v1 did, so the totals they carry are Shopify's (Codex IS1REV1 P2-2). A return that
// kept a fee is stored as placed, with the fee apart (src/importer/writes.ts); every event that names the order's total names Shopify's, which holds
// the fee: the raw outbox payload a module subscriber receives (src/modules/deliver.ts) as well as the Shopify webhook body (src/events/shopify).
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { after, before, describe, test } from "node:test";
import { mockShop, ADMIN_TOKEN } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { orders } from "../db/schema.ts";
import "../events/shopify/register.ts";
import { renderPayload } from "../events/shopify/render.ts";
import { orderPayload } from "../orders/common.ts";
import { appApi } from "./api.ts";
import { readInputs } from "./files.ts";
import { runImport } from "./run.ts";

type Row = Record<string, unknown>;
const money = (amount: string) => ({ shopMoney: { amount, currencyCode: "CAD" } });
// #1026's shape: two boards at 699.95, one returned; the refund paid 589.95 and kept 110.00. Shopify's total is 1,509.90.
const rows: Row[] = [
  { id: "gid://shopify/Order/7301", name: "#7301", email: "live7301@example.com", processedAt: "2026-10-01T10:00:00Z", currencyCode: "CAD",
    displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: false, totalDiscountsSet: money("0.00"), totalShippingPriceSet: money("0.00"),
    totalTaxSet: money("0.00"), totalPriceSet: money("1509.90"),
    transactions: [{ id: "gid://shopify/OrderTransaction/73011", kind: "SALE", status: "SUCCESS", gateway: "bogus", amountSet: money("1399.90") }],
    refunds: [{ id: "gid://shopify/Refund/73012", createdAt: "2026-10-03T10:00:00Z", totalRefundedSet: money("589.95"), refundLineItems: { nodes: [
      { lineItem: { id: "gid://shopify/LineItem/73013" }, quantity: 1, restockType: "RETURN", subtotalSet: money("699.95"), totalTaxSet: money("0.00") }] } }] },
  { id: "gid://shopify/LineItem/73013", __parentId: "gid://shopify/Order/7301", title: "Board", quantity: 2, originalUnitPriceSet: money("699.95"), requiresShipping: true },
];

let s: MockShop;
before(async () => {
  s = await mockShop("livefee");
  const { drafts } = readInputs({ bulk: ["orders.jsonl"] }, "CAD", () => rows.map((r) => JSON.stringify(r)).join("\n"));
  assert.deepEqual(drafts.errors, []);
  const report = await runImport(drafts, { api: appApi(s.app, s.orgId, ADMIN_TOKEN), dryRun: false, by: "test", record: false, liveEvents: true });
  assert.deepEqual(report.errors, []);
});
after(async () => { await s.dropAll(); });

describe("an opted-in imported order's events carry Shopify's total, the retained fee included", () => {
  test("the raw orders/create payload (what a module subscriber receives) says 1,509.90", async () => {
    const { rows: created } = await s.t_pool_rows_raw(`select payload from base.cm__outbox where topic = 'orders/create' and payload->>'imported' = 'true'`);
    assert.equal(created.length, 1);
    const p = created[0].payload as Row;
    assert.deepEqual([p.totalMinor, p.total_price], ["150990", "1509.90"]);
  });

  test("every raw order payload built from the stored order says 1,509.90 (orders/paid, orders/updated, orders/cancelled use orderPayload)", async () => {
    const [order] = await s.db.select().from(orders).where(and(eq(orders.orgId, s.orgId), eq(orders.displayName, "#7301")));
    assert.equal(order.totalMinor, 139990n, "the stored total is the order as placed");
    assert.equal(Number(orderPayload(order).total_price), 1509.9);
  });

  test("the Shopify webhook bodies of orders/create, orders/paid and orders/updated say 1,509.90", async () => {
    const [order] = await s.db.select().from(orders).where(and(eq(orders.orgId, s.orgId), eq(orders.displayName, "#7301")));
    for (const topic of ["orders/create", "orders/paid", "orders/updated"]) {
      const p = await renderPayload({ db: s.db, orgId: s.orgId, topic, shopDomain: "live.myshopify.com", metafieldNamespaces: [], at: new Date() },
        { id: order.legacyId.toString() }) as Row;
      assert.equal(p.total_price, "1509.90", topic);
    }
  });
});
