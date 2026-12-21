// A customer merge carries the imported history; what a customer spent and the store credit are in the shop's
// currency at the rate each order froze (the same figures as MQ6's accounting fixture); and the timeline shows order edits and refunds.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { orders } from "../db/schema.ts";
import { cartIn, marketWorld, pay, startCheckout } from "./test-support.ts";
import type { MarketWorld } from "./test-support.ts";

type Json = Record<string, any>;
let w: MarketWorld;
before(async () => { w = await marketWorld("mq7bcus"); });
after(async () => { await w.done(); });

describe("Customer merges, totals, store credit and timeline entries across markets", () => {
  test("a merge carries a market order, its edit and refund, and an imported order; totals and credit are in frozen shop money", async () => {
    // Ada's CAD sale (USD 24.85 when frozen) with a CAD 1.36 refund, and a CAD edit that adds a line (collected later).
    const sale = await pay(w, (await startCheckout(w, await cartIn(w, "CA", [{ variant: w.shop.A, quantity: 1 }]))).checkout, 901);
    assert.deepEqual([sale.currency, sale.totalMinor, sale.shopCurrency, sale.shopTotalMinor], ["CAD", 3379n, "USD", 2485n]);
    assert.equal((await w.admin("POST", `/orders/${sale.number}/refunds`, { amountMinor: 136, reason: "dented" })).status, 201);
    const s = (await w.ok("POST", `/orders/${sale.number}/edit-sessions`, { by: "ann" }, 201)).calculatedOrder as Json;
    await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.B.gid, quantity: 1 }, 201);
    await w.ok("POST", `/edit-sessions/${s.id}/commit`, { by: "ann", collectBalance: "later" }, 201);
    const [{ customerId: keptId }] = await w.db.select({ customerId: orders.customerId }).from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, sale.id)));
    assert.ok(keptId);
    const kept = (await w.ok("GET", `/customers/${keptId}`, undefined)).customer ?? (await w.ok("GET", `/customers/${keptId}`, undefined));
    const email = kept.email as string;

    // The same person, imported from Shopify under another address: a customer and one historical order in USD.
    const old = await w.ok("POST", "/customers", { email: "ada.old@example.com", firstName: "Ada", source: "import" }, 201);
    const imported = await w.ok("POST", "/orders/import", {
      email: "ada.old@example.com", sourceIdentifier: "hist-cus-1", currency: "USD", processedAt: "2026-01-01",
      financialStatus: "PAID", totalMinor: 2000, lineItems: [{ title: "Cap", quantity: 1, priceMinor: 2000 }],
    }, 201) as { id: string };
    const [hist] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, imported.id)));
    assert.equal(hist.customerId, old.id, "the imported order belongs to the imported customer");
    await w.ok("POST", `/customers/${old.id}/store-credit/credit`, { creditAmount: { amount: "5.00" } });

    const before = (await w.ok("GET", "/customers?includeStats=true", undefined)).customers.find((c: Json) => c.id === keptId);
    assert.equal(before.totalSpentMinor, "2385", "net of the refund, in USD at the order's frozen rate");

    const merged = await w.admin("POST", "/customers/merge", { customerOneId: old.id, customerTwoId: keptId });
    assert.equal(merged.status, 200, JSON.stringify(merged.json));
    assert.equal(merged.json.resultingCustomerId, keptId);

    // The imported order moved over and is still history; the kept customer's totals add its frozen figure to the market order's.
    const [moved] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, imported.id)));
    assert.deepEqual([moved.customerId, moved.source], [keptId, "shopify"]);
    assert.equal((await w.admin("POST", `/orders/${hist.number}/refunds`, { amountMinor: 100, reason: "x" })).status, 409, "an imported order stays read-only after a merge");
    const after = (await w.ok("GET", "/customers?includeStats=true", undefined)).customers.find((c: Json) => c.id === keptId);
    assert.deepEqual([after.ordersCount, after.totalSpentMinor], [2, "4385"]);
    assert.equal((await w.admin("GET", `/customers/${old.id}`)).status, 404);

    const credit = (await w.ok("GET", `/customers/${keptId}/store-credit`, undefined)) as Json;
    assert.equal(credit.accounts[0].balance.amount, "5.0");
    assert.match(JSON.stringify(credit), /USD/);
    const cad = await w.admin("POST", `/customers/${keptId}/store-credit/credit`, { creditAmount: { amount: "5.00", currencyCode: "CAD" } });
    assert.equal(cad.status, 400);
    assert.match(JSON.stringify(cad.json), /MISMATCHING_CURRENCY/);

    // The timeline shows what happened to the orders: the refund and the edit.
    const timeline = JSON.stringify((await w.ok("GET", `/customers/${keptId}/timeline`, undefined)));
    assert.match(timeline, /refund/i, "the refund is on the customer's timeline");
    assert.match(timeline, /edit/i, "the order edit is on the customer's timeline");
    assert.equal(email, "ada@example.com");
  });
});
