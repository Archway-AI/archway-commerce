import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { ADMIN_TOKEN, mockShop, type MockShop } from "../content/test-support.ts";
import "../events/shopify/register.ts";
import { renderPayload } from "../events/shopify/render.ts";
import { displayCurrentTotal } from "../orders/edit.ts";
import { API_VERSION } from "../http/api-version.ts";
import { appApi } from "./api.ts";
import { CANONICAL_CONTRACT_VERSION, canonicalOrderToDraft, parseCanonicalNdjsonLine } from "./canonical-ndjson.ts";
import { readInputs } from "./files.ts";
import { runImport } from "./run.ts";

const order = (number: number, priceMinor: number) => ({
  sourceIdentifier: String(number), number, name: `#${number}`, processedAt: "2026-01-01T00:00:00Z",
  currency: "USD", financialStatus: "PAID", lineItems: [{ title: "Book", quantity: 1, priceMinor }], totalMinor: priceMinor,
});
const freight = { ...order(9811, 2499), shippingMinor: 2999, discountMinor: 5498, subtotalMinor: 0, totalMinor: 0,
  shippingLines: [{ title: "Rush", priceMinor: 2999, discountedPriceMinor: 0 }] };
const gbp = { presentmentCurrency: "GBP", presentmentAmountMinor: 4059 };
const sale = { ...gbp, sourceId: "sale", kind: "SALE", status: "SUCCESS", amountMinor: 5167, currency: "USD" };
const refund = { ...gbp, sourceId: "fx", amountMinor: 5182 };
const markets = { ...order(9812, 5168), financialStatus: "REFUNDED", presentmentCurrency: "GBP", presentmentTotalMinor: 4059,
  transactions: [sale], refunds: [refund] };
const edited = { ...order(9813, 4769), shippingMinor: 3398, totalMinor: 8167, currentTotalMinor: 5168, financialStatus: "PARTIALLY_REFUNDED",
  refunds: [
    { sourceId: "empty", amountMinor: 0, createdAt: "2026-01-01T00:01:00Z" },
    { sourceId: "cash", amountMinor: 2600, createdAt: "2026-01-01T00:03:00Z" },
  ] };

async function shown(s: MockShop, number: number) {
  const { legacy } = await s.one("select legacy_id::text legacy from base.cm__orders where number=$1", [number]);
  const response = await s.app.request(`/admin/api/${API_VERSION}/graphql.json`, { method: "POST",
    headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN },
    body: JSON.stringify({ query: `{ order(id:"gid://shopify/Order/${legacy}") {
      displayFulfillmentStatus totalDiscountsSet { shopMoney { amount } } totalShippingPriceSet { shopMoney { amount } } subtotalPriceSet { shopMoney { amount } }
      totalRefundedSet { shopMoney { amount } } refunds { totalRefundedSet { shopMoney { amount } } } currentTotalPriceSet { shopMoney { amount } }
    } }` }) });
  const body = await response.json() as Record<string, any>;
  assert.equal(body.errors, undefined);
  const hook = await renderPayload({ db: s.db, orgId: s.orgId, topic: "orders/updated", shopDomain: "test.myshopify.com", metafieldNamespaces: [], at: new Date() }, { id: legacy }) as Record<string, any>;
  return { admin: body.data.order, hook };
}

describe("Shopify history and ledger cash", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("history_parity"); });
  after(async () => { await s.dropAll(); });

  test("stacked shipping and merchandise discounts keep net freight in the ledger", async () => {
    await s.ok("POST", "/orders/import", freight, 201);
    assert.deepEqual(await s.one("select discount_minor,shipping_minor from base.cm__orders where number=9811"), { discount_minor: "2499", shipping_minor: "0" });
    const { admin, hook } = await shown(s, 9811);
    assert.deepEqual([admin.totalDiscountsSet.shopMoney.amount, admin.totalShippingPriceSet.shopMoney.amount, admin.subtotalPriceSet.shopMoney.amount].map(Number), [54.98, 29.99, 0]);
    assert.deepEqual([hook.total_discounts, hook.subtotal_price], ["54.98", "0.00"]);
  });

  test("$0 subscriber-credit and combined book+shipping free orders with net-$0 shipping keep exact ledger invariants", async () => {
    // 1. Direct POST /orders/import: $0 subscriber-credit line + free-shipping discount ($3.99), shippingMinor already net (0).
    await s.ok("POST", "/orders/import", {
      sourceIdentifier: "9841",
      number: 9841,
      name: "#9841",
      email: "reader@storybook.example",
      processedAt: "2026-01-02T11:12:10Z",
      currency: "USD",
      financialStatus: "PAID",
      lineItems: [{ title: "Forest Lantern Tale", variantTitle: "Hardcover / Subscriber Credit", sku: "SB-FLT-SUBC", quantity: 1, priceMinor: 0, discountMinor: 0 }],
      subtotalMinor: 0,
      shippingMinor: 0,
      taxMinor: 0,
      discountMinor: 399,
      totalMinor: 0,
      discountCodes: ["FREESHIPCREDIT"],
    }, 201);
    assert.deepEqual(
      await s.one("select subtotal_minor,discount_minor,shipping_minor,tax_minor,total_minor from base.cm__orders where number=9841"),
      { subtotal_minor: "0", discount_minor: "0", shipping_minor: "0", tax_minor: "0", total_minor: "0" },
    );
    const creditShown = await shown(s, 9841);
    assert.deepEqual(
      [creditShown.admin.totalDiscountsSet.shopMoney.amount, creditShown.admin.totalShippingPriceSet.shopMoney.amount, creditShown.admin.subtotalPriceSet.shopMoney.amount].map(Number),
      [3.99, 3.99, 0],
    );
    assert.deepEqual([creditShown.hook.total_discounts, creditShown.hook.subtotal_price], ["3.99", "0.00"]);

    // 2. Canonical NDJSON -> POST /orders/import: $44.99 book 100% discounted + $3.99 free shipping, line discount_minor=0 placeholder.
    const comboParsed = parseCanonicalNdjsonLine(JSON.stringify({
      contract_version: CANONICAL_CONTRACT_VERSION,
      entity_type: "order",
      source_system: "shopify",
      external_id: "9842",
      source_updated_at: "2026-01-02T21:02:41.000Z",
      source_created_at: "2026-01-02T21:02:42.000Z",
      is_deleted: false,
      order_number: 9842,
      order_name: "#9842",
      customer_external_id: "501",
      email: "gift@storybook.example",
      currency: "USD",
      subtotal_minor: 0,
      tax_minor: 0,
      shipping_minor: 0,
      discount_minor: 4898,
      total_minor: 0,
      financial_status: "paid",
      fulfillment_status: null,
      cancelled_at: null,
      closed_at: null,
      tags: "transactional",
      note: null,
      payload_json: JSON.stringify({
        processed_at: "2026-01-02T21:02:41.000Z",
        discount_codes: ["STORYBOOK-BOOK|STORYBOOK-SHIP"],
        line_items: [{ id: "98421", title: "Moonlit Compass", sku: "SB-MLC-STD", quantity: 1, price_minor: 4499, discount_minor: 0, requires_shipping: true }],
      }),
    }), 1);
    assert.equal(comboParsed.ok, true);
    assert.equal(comboParsed.record.entity_type, "order");
    await s.ok("POST", "/orders/import", canonicalOrderToDraft(comboParsed.record).body, 201);
    assert.deepEqual(
      await s.one("select subtotal_minor,discount_minor,shipping_minor,tax_minor,total_minor from base.cm__orders where number=9842"),
      { subtotal_minor: "4499", discount_minor: "4499", shipping_minor: "0", tax_minor: "0", total_minor: "0" },
    );
    const comboShown = await shown(s, 9842);
    assert.deepEqual(
      [comboShown.admin.totalDiscountsSet.shopMoney.amount, comboShown.admin.totalShippingPriceSet.shopMoney.amount, comboShown.admin.subtotalPriceSet.shopMoney.amount].map(Number),
      [48.98, 3.99, 0],
    );

    // 3. 100% discounted item + partial shipping discount ($3.99 off $5.99) with net shippingMinor=200 and tax=16 keeps net shipping and tax exact.
    await s.ok("POST", "/orders/import", {
      sourceIdentifier: "9843",
      number: 9843,
      name: "#9843",
      email: "buyer@storybook.example",
      processedAt: "2026-01-02T20:17:45Z",
      currency: "USD",
      financialStatus: "PAID",
      lineItems: [
        { title: "Moonlit Compass", sku: "SB-MLC-STD", quantity: 1, priceMinor: 1999, discountMinor: 1999 },
        { title: "Forest Lantern Tale", sku: "SB-FLT-SUBC", quantity: 1, priceMinor: 0, discountMinor: 0 },
      ],
      subtotalMinor: 0,
      shippingMinor: 200,
      taxMinor: 16,
      discountMinor: 2398,
      totalMinor: 216,
      discountCodes: ["BOOKFREE", "SHIP399"],
    }, 201);
    assert.deepEqual(
      await s.one("select subtotal_minor,discount_minor,shipping_minor,tax_minor,total_minor from base.cm__orders where number=9843"),
      { subtotal_minor: "1999", discount_minor: "1999", shipping_minor: "200", tax_minor: "16", total_minor: "216" },
    );
    const partialShipShown = await shown(s, 9843);
    assert.deepEqual(
      [partialShipShown.admin.totalDiscountsSet.shopMoney.amount, partialShipShown.admin.totalShippingPriceSet.shopMoney.amount, partialShipShown.admin.subtotalPriceSet.shopMoney.amount].map(Number),
      [23.98, 5.99, 0],
    );

    // 4. Unproven $0 line with shipping discount but no subtotalMinor/shippingLines still fails closed with 400.
    const unprovenZero = await s.admin("POST", "/orders/import", {
      sourceIdentifier: "9844-invalid",
      number: 9844,
      name: "#9844",
      processedAt: "2026-01-02T20:00:00Z",
      currency: "USD",
      financialStatus: "PAID",
      lineItems: [{ title: "Forest Lantern Tale", quantity: 1, priceMinor: 0 }],
      shippingMinor: 0,
      taxMinor: 0,
      discountMinor: 399,
      totalMinor: 0,
    });
    assert.equal(unprovenZero.status, 400);

    // Every imported order satisfies all database money and stock invariants.
    assert.deepEqual(await s.t_pool_rows(readFileSync(new URL("../../scripts/check-invariants.sql", import.meta.url), "utf8")), []);
  });

  test("Markets refund cash stops at capture while both surfaces show the source refund", async () => {
    await s.ok("POST", "/orders/import", markets, 201);
    assert.equal((await s.one("select refunded_minor from base.cm__orders where number=9812")).refunded_minor, "5167");
    const { admin, hook } = await shown(s, 9812);
    assert.deepEqual([admin.totalRefundedSet.shopMoney.amount, admin.refunds[0].totalRefundedSet.shopMoney.amount, hook.refunds[0].transactions[0].amount].map(Number), [51.82, 51.82, 51.82]);
  });

  test("Markets accepts a partial refund within capture after the yen strengthens by 12%", async () => {
    await s.ok("POST", "/orders/import", {
      ...order(9835, 10000), financialStatus: "PARTIALLY_REFUNDED", presentmentCurrency: "JPY", presentmentTotalMinor: 8000,
      transactions: [{ ...sale, presentmentCurrency: "JPY", amountMinor: 10000, presentmentAmountMinor: 8000 }],
      refunds: [{ sourceId: "partial-jpy", presentmentCurrency: "JPY", amountMinor: 5600, presentmentAmountMinor: 4000 }],
    }, 201);
    const { admin } = await shown(s, 9835);
    assert.equal(Number(admin.totalRefundedSet.shopMoney.amount), 56);
    assert.deepEqual(await s.t_pool_rows(readFileSync(new URL("../../scripts/check-invariants.sql", import.meta.url), "utf8")), []);
  });

  for (const [reason, number, total, captured, amountMinor, presentmentAmountMinor] of [
    ["million-dollar refund", 9830, 5167, 5167, 100_000_000, 4059],
    ["20% drift", 9831, 5167, 5167, 6201, 4059],
    ["inflated rate on a partial buyer refund", 9832, 5167, 5167, 5182, 3000],
    ["one cent over the capture cap", 9833, 5168, 5167, 5684, 4059],
    ["one cent over the order cap", 9834, 5167, 5168, 5684, 4059],
  ] as const) {
    test(`Markets rejects ${reason}`, async () => {
      const response = await s.admin("POST", "/orders/import", {
        ...markets, ...order(number, total), financialStatus: "REFUNDED",
        transactions: [{ ...sale, amountMinor: captured }], refunds: [{ ...refund, sourceId: `fx-${number}`, amountMinor, presentmentAmountMinor }],
      });
      assert.equal(response.status, 400);
    });
  }

  test("Markets allows a cent of rounding on a ten-cent sale", async () => {
    await s.ok("POST", "/orders/import", {
      ...order(9816, 10), financialStatus: "REFUNDED", presentmentCurrency: "GBP", presentmentTotalMinor: 8,
      transactions: [{ ...sale, amountMinor: 10, presentmentAmountMinor: 8 }],
      refunds: [{ ...refund, sourceId: "tiny", amountMinor: 11, presentmentAmountMinor: 8 }],
    }, 201);
    const { admin, hook } = await shown(s, 9816);
    assert.equal(admin.totalRefundedSet.shopMoney.amount, "0.11");
    assert.equal(hook.refunds[0].transactions[0].amount, "0.11");
  });

  test("a final FX refund still appears when the previous refund used the capture", async () => {
    await s.ok("POST", "/orders/import", { ...markets, number: 9815, sourceIdentifier: "9815", name: "#9815", refunds: [
      { ...refund, amountMinor: 5167, presentmentAmountMinor: 4047, sourceId: "first", createdAt: "2026-01-01T00:01:00Z" },
      { ...refund, amountMinor: 15, presentmentAmountMinor: 12, sourceId: "last", createdAt: "2026-01-01T00:03:00Z" },
    ] }, 201);
    const { hook } = await shown(s, 9815);
    assert.deepEqual(hook.refunds.flatMap((r: { transactions: { amount: string }[] }) => r.transactions.map((t) => t.amount)).sort(), ["0.15", "51.67"]);
  });

  test("an edited order retains both refunds with only one cash movement", async () => {
    await s.ok("POST", "/orders/import", edited, 201);
    const { admin, hook } = await shown(s, 9813);
    assert.deepEqual([admin.refunds.length, hook.refunds.length, admin.currentTotalPriceSet.shopMoney.amount, hook.current_total_price], [2, 2, "51.68", "51.68"]);
    assert.equal((await s.one("select count(*) n from base.cm__payment_transactions t join base.cm__orders o on t.order_id=o.id where o.number=9813 and t.kind='refund'")).n, "1");
  });

  test("Shopify counts a refunded unshipped unit as complete while the ledger counts only shipments", async () => {
    await s.ok("POST", "/orders/import", {
      ...order(9814, 1000), totalMinor: 2000, lineItems: [{ title: "Book", priceMinor: 1000, quantity: 2 }],
      financialStatus: "PARTIALLY_REFUNDED", fulfillmentStatus: "FULFILLED",
      fulfillments: [{ sourceId: "sent", lineItems: [{ lineIndex: 0, quantity: 1 }] }],
      refunds: [{ sourceId: "unused", amountMinor: 1000, lineItems: [{ lineIndex: 0, quantity: 1, subtotalMinor: 1000, taxMinor: 0, restockType: "NO_RESTOCK" }] }],
    }, 201);
    assert.equal((await s.one("select fulfillment_status from base.cm__orders where number=9814")).fulfillment_status, "partial");
    const { admin, hook } = await shown(s, 9814);
    assert.equal(admin.displayFulfillmentStatus, "FULFILLED");
    assert.equal(hook.fulfillment_status, "fulfilled");
  });

  test("unproven discounts and over-refunds fail closed", async () => {
    for (const bad of [
      { ...freight, shippingLines: undefined, subtotalMinor: undefined },
      { ...freight, discountMinor: 5499 },
      { ...freight, lineItems: [{ ...freight.lineItems[0], discountMinor: 2500 }] },
      { ...order(9820, 5168), refunds: [{ sourceId: "over", amountMinor: 5182 }] },
      { ...markets, presentmentCurrency: "USD" },
      { ...markets, transactions: [{ ...sale, presentmentAmountMinor: 4058 }] },
      { ...markets, transactions: [] },
      { ...markets, transactions: [{ ...sale, amountMinor: 0 }] },
      { ...markets, refunds: [{ ...refund, presentmentCurrency: "CAD" }] },
      { ...markets, refunds: [{ ...refund, presentmentAmountMinor: undefined }] },
      { ...markets, presentmentCurrency: "USD", transactions: [{ ...sale, presentmentCurrency: "USD" }], refunds: [{ ...refund, presentmentCurrency: "USD" }] },
      { ...markets, refunds: [{ ...refund, amountMinor: 5000, presentmentAmountMinor: 4060 }] },
    ]) assert.equal((await s.admin("POST", "/orders/import", { ...bad, sourceIdentifier: "invalid" })).status, 400);
  });

  test("the imported baseline composes with later changes while the write API stays read-only", async () => {
    const { id, history } = await s.one(`select l.id, o.shopify_history history from base.cm__order_lines l
      join base.cm__orders o on o.id=l.order_id where o.number=9813`);
    const edit = await s.admin("POST", "/orders/9813/edits", { by: "test", changes: [{ op: "remove", lineId: id }] });
    assert.equal(edit.status, 409);
    assert.match(edit.json.error, /read-only/);
    const current = displayCurrentTotal({ source: "shopify", shopifyHistory: history, totalMinor: 8167n, exchangePaidMinor: 0n },
      [{ priceDifferenceMinor: -100n }], [{ id: "later", status: "succeeded", shippingMinor: 399n, taxMinor: 0n }], []);
    assert.equal(current, 4669n);
  });

  test("CSV reimport reconstructs history and both ledgers satisfy all invariants", async () => {
    const again = await mockShop("parity_again");
    try {
      const csv = await (await s.app.request(`/admin/v1/orgs/${s.orgId}/orders/export.csv`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } })).text();
      const { drafts } = readInputs({ orders: ["orders.csv"] }, "USD", () => csv);
      assert.deepEqual(drafts.errors, []);
      const report = await runImport(drafts, { api: appApi(again.app, again.orgId, ADMIN_TOKEN), dryRun: false, by: "test" });
      assert.deepEqual(report.errors, []);
      for (const n of [9811, 9812, 9813, 9814, 9815, 9816]) assert.deepEqual((await shown(again, n)).admin, (await shown(s, n)).admin);
      for (const shop of [s, again]) assert.deepEqual(await shop.t_pool_rows(readFileSync(new URL("../../scripts/check-invariants.sql", import.meta.url), "utf8")), []);
    } finally { await again.dropAll(); }
  });
});
