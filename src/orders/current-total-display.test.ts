// CURRENTTOTAL1: the current total an order shows (Shopify's currentTotalPriceSet) is its total after edits and after refunds of items, shipping
// and their tax. A refund of money alone (goodwill) leaves it. The REST order, the Admin GraphQL order and the orders/updated webhook show the
// same number. The balance (what is owed, what an edit could refund) is the balance code's own, and these refunds leave it as it was.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Db } from "../db/client.ts";
import { API_VERSION } from "../http/api-version.ts";
import { renderPayload } from "../events/shopify/render.ts";
import "../events/shopify/orders.ts";
import { ADMIN_TOKEN, orderWorld } from "./test-support.ts";
import type { Json, OrderWorld } from "./test-support.ts";

type Order = { id: string; number: number; legacyId: bigint | string };

describe("the current total an order shows", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("currenttotal", { stockA: 50 }); });
  after(async () => { await w.done(); });

  const minorOf = (amount: string) => {
    const [whole, cents = ""] = amount.split(".");
    return (BigInt(whole) * 100n + BigInt((cents + "00").slice(0, 2))).toString();
  };
  const legacy = async (o: Order) => (await w.t.pool.query("select legacy_id::text as id from base.cm__orders where id = $1", [o.id])).rows[0].id as string;
  const rest = async (o: Order) => (await w.ok("GET", `/orders/${o.number}`, undefined)).order as Json;
  /** The current total each surface shows, in minor units: REST GET /orders/:id, Admin GraphQL currentTotalPriceSet, the orders/updated webhook. */
  const shown = async (o: Order) => {
    const id = await legacy(o);
    const res = await w.app.request(`/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN },
      body: JSON.stringify({ query: `{ order(id: "gid://shopify/Order/${id}") { currentTotalPriceSet { shopMoney { amount } } } }` }),
    });
    const gql = await res.json() as Json;
    assert.equal(res.status, 200, JSON.stringify(gql));
    const hook = await renderPayload({ db: w.t.db as Db, orgId: w.shop.orgId, topic: "orders/updated", shopDomain: "test.myshopify.com", metafieldNamespaces: [], at: new Date() }, { id }) as Json;
    return {
      rest: (await rest(o)).currentTotalMinor as string,
      graphql: minorOf(gql.data.order.currentTotalPriceSet.shopMoney.amount),
      webhook: minorOf(hook.current_total_price),
      webhookSet: minorOf(hook.current_total_price_set.shop_money.amount),
    };
  };
  /** Asserts every surface shows `expected`. */
  const expectTotal = async (o: Order, expected: string) => {
    assert.deepEqual(await shown(o), { rest: expected, graphql: expected, webhook: expected, webhookSet: expected });
  };
  /** The order's balance as the order read gives it: what is owed and what an edit could refund. */
  const balance = async (o: Order) => {
    const v = await rest(o);
    return { owed: v.amountOwedMinor as string, refundable: v.amountRefundableByEditMinor as string };
  };
  const lineOf = async (o: Order, variantId: string) => (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1 and variant_id = $2 order by id limit 1", [o.id, variantId])).rows[0].id as string;
  const refund = (o: Order, body: Json) => w.ok("POST", `/orders/${o.id}/refunds`, { reason: "currenttotal", ...body }, 201);
  /** One A (2000), one B (1000) and shipping (500): 3500, paid. */
  const placed = (): Promise<Order> => w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }]);

  test("Brief's native case: two A and shipping (45.00), one A refunded (20.00): 25.00", async () => {
    const o = await w.place([{ variant: w.shop.A, quantity: 2 }]);
    await expectTotal(o, "4500");
    await refund(o, { refundLineItems: [{ lineItemId: await lineOf(o, w.shop.A.id), quantity: 1 }] });
    assert.deepEqual(await balance(o), { owed: "0", refundable: "0" });
    await expectTotal(o, "2500");
  });

  test("an item refund takes the item off", async () => {
    const o = await placed();
    await refund(o, { refundLineItems: [{ lineItemId: await lineOf(o, w.shop.B.id), quantity: 1 }] });
    assert.deepEqual(await balance(o), { owed: "0", refundable: "0" });
    await expectTotal(o, "2500");
  });

  test("a line refunded for less than it is worth: the line comes off whole (Shopify's current total drops the refunded units)", async () => {
    const o = await placed();
    await refund(o, { amountMinor: 600, refundLineItems: [{ lineItemId: await lineOf(o, w.shop.B.id), quantity: 1 }] });
    assert.deepEqual(await balance(o), { owed: "0", refundable: "0" });
    await expectTotal(o, "2500");
  });

  test("a shipping-only refund takes the shipping off", async () => {
    const o = await placed();
    await refund(o, { shipping: { fullRefund: true } });
    assert.deepEqual(await balance(o), { owed: "0", refundable: "0" });
    await expectTotal(o, "3000");
  });

  test("a goodwill refund (money alone) leaves the total", async () => {
    const o = await placed();
    await refund(o, { amountMinor: 200 });
    assert.deepEqual(await balance(o), { owed: "0", refundable: "0" });
    await expectTotal(o, "3500");
  });

  test("a mix: an item, the shipping and goodwill: only the item and the shipping come off", async () => {
    const o = await placed();
    await refund(o, { refundLineItems: [{ lineItemId: await lineOf(o, w.shop.B.id), quantity: 1 }] });
    await refund(o, { shipping: { fullRefund: true } });
    await refund(o, { amountMinor: 300 });
    assert.deepEqual(await balance(o), { owed: "0", refundable: "0" });
    await expectTotal(o, "2000");
  });

  test("an edited order, then refunded: the edit's credit paid back by amount does not come off twice", async () => {
    const o = await placed();
    await w.ok("POST", `/orders/${o.number}/edits`, { by: "ann", changes: [{ op: "remove", lineId: await lineOf(o, w.shop.B.id) }] }, 201);
    assert.deepEqual(await balance(o), { owed: "0", refundable: "1000" });
    await expectTotal(o, "2500");
    await refund(o, { amountMinor: 1000 });
    assert.deepEqual(await balance(o), { owed: "0", refundable: "0" });
    await expectTotal(o, "2500");
  });

  // This base refuses new exchanges (409 "Exchanges are not available yet"), so the paid exchange balance (db/0719) is written as a historic order holds it.
  test("a paid exchange balance stays in the total, and an item refund still comes off", async () => {
    const o = await placed();
    await w.t.pool.query("update base.cm__orders set exchange_paid_minor = 1000 where id = $1", [o.id]);
    await expectTotal(o, "4500");
    await refund(o, { refundLineItems: [{ lineItemId: await lineOf(o, w.shop.B.id), quantity: 1 }] });
    await expectTotal(o, "3500");
  });

  // Imported orders. The importer on this base writes a refund as an amount: it names no lines and no shipping, so it reads as money alone.
  // The refund-line shape (PR #107) is written here by hand: lines net of tax, the tax on the line or on the refund row, the shipping on the row.
  type ImportLine = { title: string; quantity: number; priceMinor: number; taxMinor?: number };
  const importOrder = async (source: string, lines: ImportLine[], o: { shippingMinor?: number; taxMinor?: number; totalMinor: number; refunds: number[] }): Promise<Order> => {
    const made = await w.ok("POST", "/orders/import", {
      sourceIdentifier: source, currency: "CAD", processedAt: "2026-01-01T00:00:00Z", financialStatus: "PARTIALLY_REFUNDED", totalMinor: o.totalMinor,
      shippingMinor: o.shippingMinor ?? 0, taxMinor: o.taxMinor ?? 0, lineItems: lines,
      refunds: o.refunds.map((amountMinor, i) => ({ sourceId: `${source}-r${i}`, amountMinor, createdAt: `2026-01-0${i + 2}T00:00:00Z` })),
    }, 201);
    const { rows: [row] } = await w.t.pool.query("select id, number, legacy_id from base.cm__orders where id = $1", [made.id]);
    return { id: row.id, number: row.number, legacyId: row.legacy_id };
  };
  const importedRefunds = async (o: Order) => (await w.t.pool.query("select id from base.cm__refunds where order_id = $1 order by created_at", [o.id])).rows.map((r) => r.id as string);
  const importedLines = async (o: Order) => (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1 order by shopify_line_position", [o.id])).rows.map((r) => r.id as string);
  /** Writes refund `r`'s breakdown in the refund-line shape: its lines (net of tax, tax on the line) and, on the row, its shipping and tax. */
  const breakDown = async (o: Order, r: number, lines: { line: number; quantity: number; netMinor: number; taxMinor?: number }[], row: { shippingMinor?: number; taxMinor?: number } = {}) => {
    const refundId = (await importedRefunds(o))[r];
    const lineIds = await importedLines(o);
    for (const l of lines) {
      await w.t.pool.query(
        "insert into base.cm__refund_lines (org_id, refund_id, order_id, order_line_id, quantity, amount_minor, subtotal_minor, tax_minor) values ($1, $2, $3, $4, $5, $6, $6, $7)",
        [w.shop.orgId, refundId, o.id, lineIds[l.line], l.quantity, l.netMinor, l.taxMinor ?? 0]);
    }
    await w.t.pool.query("update base.cm__refunds set shipping_minor = $2, tax_minor = $3 where id = $1", [refundId, row.shippingMinor ?? 0, row.taxMinor ?? 0]);
  };
  const three = (title: string): ImportLine[] => [1, 2, 3].map((n) => ({ title: `${title} ${n}`, quantity: 1, priceMinor: 1100 }));

  test("imported, as this base's importer writes it: refunds name no lines, so they read as money alone and leave the total", async () => {
    const o = await importOrder("ct-codex-amounts", three("Cap"), { totalMinor: 3300, refunds: [1100, 1100, 200] });
    const before = await balance(o);
    assert.deepEqual(await balance(o), before);
    await expectTotal(o, "3300");
  });

  test("imported, Codex's case: 33.00, two 11.00 item refunds and 2.00 goodwill: 11.00", async () => {
    const o = await importOrder("ct-codex", three("Cap"), { totalMinor: 3300, refunds: [1100, 1100, 200] });
    const before = await balance(o);
    await breakDown(o, 0, [{ line: 0, quantity: 1, netMinor: 1100 }]);
    await breakDown(o, 1, [{ line: 1, quantity: 1, netMinor: 1100 }]);
    assert.deepEqual(await balance(o), before);
    await expectTotal(o, "1100");
  });

  test("imported #1020 shape: all items and the shipping refunded: 0 (was 7700)", async () => {
    const o = await importOrder("ct-1020", [{ title: "Hat", quantity: 2, priceMinor: 3500 }], { shippingMinor: 700, totalMinor: 7700, refunds: [7700] });
    const before = await balance(o);
    await breakDown(o, 0, [{ line: 0, quantity: 2, netMinor: 7000 }], { shippingMinor: 700 });
    assert.deepEqual(await balance(o), before);
    await expectTotal(o, "0");
  });

  test("imported #1021 shape: an item and its tax (tax on the line only) refunded: 4353 (was 6529)", async () => {
    const o = await importOrder("ct-1021", [{ title: "Mug", quantity: 1, priceMinor: 1926, taxMinor: 250 }, { title: "Pot", quantity: 1, priceMinor: 3853, taxMinor: 500 }],
      { taxMinor: 750, totalMinor: 6529, refunds: [2176] });
    const before = await balance(o);
    await breakDown(o, 0, [{ line: 0, quantity: 1, netMinor: 1926, taxMinor: 250 }]);
    assert.deepEqual(await balance(o), before);
    await expectTotal(o, "4353");
  });

  test("imported #1021 shape with the tax on the refund row as well: the tax comes off once", async () => {
    const o = await importOrder("ct-1021-row", [{ title: "Mug", quantity: 1, priceMinor: 1926, taxMinor: 250 }, { title: "Pot", quantity: 1, priceMinor: 3853, taxMinor: 500 }],
      { taxMinor: 750, totalMinor: 6529, refunds: [2176] });
    await breakDown(o, 0, [{ line: 0, quantity: 1, netMinor: 1926, taxMinor: 250 }], { taxMinor: 250 });
    await expectTotal(o, "4353");
  });

  test("imported #1022 shape: one item refunded: 5500 (was 7700)", async () => {
    const o = await importOrder("ct-1022", [{ title: "Bag", quantity: 1, priceMinor: 2200 }, { title: "Coat", quantity: 1, priceMinor: 5500 }], { totalMinor: 7700, refunds: [2200] });
    const before = await balance(o);
    await breakDown(o, 0, [{ line: 0, quantity: 1, netMinor: 2200 }]);
    assert.deepEqual(await balance(o), before);
    await expectTotal(o, "5500");
  });

  test("imported #1024 shape: two of three items in one refund: 1100 (was 3300)", async () => {
    const o = await importOrder("ct-1024", three("Pin"), { totalMinor: 3300, refunds: [2200] });
    const before = await balance(o);
    await breakDown(o, 0, [{ line: 0, quantity: 1, netMinor: 1100 }, { line: 1, quantity: 1, netMinor: 1100 }]);
    assert.deepEqual(await balance(o), before);
    await expectTotal(o, "1100");
  });

  test("never below 0: refunds that name more than the order is worth show 0", async () => {
    const o = await importOrder("ct-floor", three("Tag"), { totalMinor: 3300, refunds: [3300] });
    await breakDown(o, 0, [{ line: 0, quantity: 3, netMinor: 3300 }], { shippingMinor: 500, taxMinor: 400 });
    await expectTotal(o, "0");
  });

  test("a failed refund takes nothing off", async () => {
    const o = await importOrder("ct-failed", three("Cup"), { totalMinor: 3300, refunds: [1100] });
    await breakDown(o, 0, [{ line: 0, quantity: 1, netMinor: 1100 }]);
    await w.t.pool.query("update base.cm__refunds set status = 'failed' where order_id = $1", [o.id]);
    await expectTotal(o, "3300");
  });
});
