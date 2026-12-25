// The importer carries money the way Shopify states it. Each order is synthetic, built from the figures of the first Shopify dev-store oracle run
// (bugs 1, 2 and 4; bug 3 is tax-included.test.ts): refunds keep their line items and shipping, gift card lines are no sale, and
// what was captured is what the payment transactions took.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { products, variants } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { anonymizeExport } from "../../scripts/verify/oracle/anonymize.ts";
import "../events/shopify/register.ts";
import { renderPayload } from "../events/shopify/render.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { API_VERSION } from "../http/api-version.ts";
import { suggestRefund } from "../orders/refund.ts";
import { salesByProduct, salesOverTime, salesOverTimeSemantic } from "../reports/reports.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { appApi } from "./api.ts";
import { readInputs } from "./files.ts";
import { orderImportInput } from "./input.ts";
import { runImport } from "./run.ts";

type Row = Record<string, unknown>;
type Json = any;
type SharedDb = { t: Awaited<ReturnType<typeof testDatabase>>; app: Awaited<ReturnType<typeof createApp>> };
let sharedDbPromise: Promise<SharedDb> | undefined;
const getSharedDb = () => (sharedDbPromise ??= (async () => {
  const t = await testDatabase("oracle_money_shared");
  const app = await createApp(t.db, undefined, {
    admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}),
  });
  return { t, app };
})());
after(async () => {
  if (sharedDbPromise) {
    const shared = await sharedDbPromise.catch(() => undefined);
    await shared?.t.drop();
  }
});

async function mockShop(tag: string, opts: { isolated?: boolean } = {}) {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  if (opts.isolated) {
    t = await testDatabase(tag);
    app = await createApp(t.db, undefined, {
      admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}),
    });
  } else {
    ({ t, app } = await getSharedDb());
  }
  const { orgId } = await seedShop(t.db);
  const shopToken = testKey(`oracle-${orgId}`);
  await seedKey(t.db, orgId, shopToken);
  return {
    ...t, app, orgId, token: shopToken,
    async admin(method: string, path: string, body?: unknown, token: string | null = shopToken): Promise<{ status: number; json: Json }> {
      const res = await app.request(`/admin/v1/orgs/${orgId}${path}`, {
        method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, json: await res.json() };
    },
    async ok(method: string, path: string, body?: unknown, status = 200): Promise<Json> {
      const res = await this.admin(method, path, body);
      assert.equal(res.status, status, JSON.stringify(res.json));
      return res.json;
    },
    async topics(): Promise<string[]> {
      const { rows } = await t.pool.query<{ topic: string }>("select topic from base.cm__outbox where org_id = $1 order by created_at, id", [orgId]);
      return rows.map((r) => r.topic);
    },
    async one<T = Json>(sql: string, params: unknown[] = []): Promise<T> {
      const { rows } = await t.pool.query(sql, params);
      return rows[0] as T;
    },
    async t_pool_rows(sql: string, params: unknown[] = []): Promise<Json[]> { return (await t.pool.query(sql, params)).rows; },
    async t_pool_rows_raw(sql: string, params: unknown[] = []): Promise<{ rows: Json[] }> { return t.pool.query(sql, params); },
    async dropAll() {
      if (opts.isolated) await t.drop();
    },
  };
}
type MockShop = Awaited<ReturnType<typeof mockShop>>;
const ALL_TIME = { from: null, to: null, interval: "total", timezone: "UTC" } as const;

const currencyOf = async (s: MockShop) => (await s.one<{ currency: string }>("select currency from base.cm__shops where org_id = $1", [s.orgId])).currency;
/** The rows as a bulk export file: "CUR" is the shop's currency. */
const bulkText = (rows: Row[], currency: string) => rows.map((r) => JSON.stringify(r).replaceAll("CUR", currency)).join("\n");
async function importBulk(s: MockShop, rows: Row[] | string) {
  const currency = await currencyOf(s);
  const text = typeof rows === "string" ? rows : bulkText(rows, currency);
  const { drafts } = readInputs({ bulk: ["orders.jsonl"] }, currency, () => text);
  assert.deepEqual(drafts.errors, []);
  const report = await runImport(drafts, { api: appApi(s.app, s.orgId, s.token), dryRun: false, by: "test", record: false });
  assert.equal(report.errors.length, 0, JSON.stringify(report.errors));
}
/** Every violated money and stock invariant of the shop's database (scripts/check-invariants.sql). */
const INVARIANTS = readFileSync(new URL("../../scripts/check-invariants.sql", import.meta.url), "utf8");
const violations = async (s: MockShop) => (await s.t_pool_rows_raw(INVARIANTS)).rows;
const money = (amount: string) => ({ shopMoney: { amount, currencyCode: "CUR" } });
const tax = (amount: string) => [{ title: "Tax", rate: 0.1, priceSet: money(amount) }];
const order = (id: number, fields: Row) => ({
  id: `gid://shopify/Order/${id}`, name: `#${id}`, email: `buyer${id}@example.com`, processedAt: "2026-10-01T10:00:00Z", currencyCode: "CUR",
  totalDiscountsSet: money("0.00"), totalShippingPriceSet: money("0.00"), totalTaxSet: money("0.00"), ...fields,
});
const line = (id: number, orderId: number, title: string, quantity: number, price: string, fields: Row = {}) => ({
  id: `gid://shopify/LineItem/${id}`, __parentId: `gid://shopify/Order/${orderId}`, title, quantity, originalUnitPriceSet: money(price), requiresShipping: true, ...fields,
});
const sale = (id: number, amount: string) => ({ id: `gid://shopify/OrderTransaction/${id}`, kind: "SALE", status: "SUCCESS", gateway: "shopify_payments", amountSet: money(amount) });
const refundLine = (lineId: number, quantity: number, subtotal: string, lineTax: string) =>
  ({ lineItem: { id: `gid://shopify/LineItem/${lineId}` }, quantity, restockType: "NO_RESTOCK", subtotalSet: money(subtotal), totalTaxSet: money(lineTax) });
const refundShipping = (subtotal: string, shippingTax: string) => ({ subtotalAmountSet: money(subtotal), taxAmountSet: money(shippingTax) });

describe("imported refunds keep Shopify's line items and shipping (oracle bug 1)", () => {
  let s: MockShop;
  before(async () => {
    s = await mockShop("imr");
    await importBulk(s, [
      // Full refund 77.00: the item, its tax, the shipping and the shipping's tax. The refund's line items arrive as bulk child lines.
      order(2001, { displayFinancialStatus: "REFUNDED", totalPriceSet: money("77.00"), totalShippingPriceSet: money("20.00"), totalTaxSet: money("7.00"),
        shippingLine: { title: "Standard" }, transactions: [sale(92001, "77.00")],
        refunds: [{ id: "gid://shopify/Refund/93001", createdAt: "2026-10-02T10:00:00Z", totalRefundedSet: money("77.00"), refundShippingLines: { nodes: [refundShipping("20.00", "2.00")] } }] }),
      line(94001, 2001, "Field Jacket", 1, "50.00", { taxLines: tax("5.00") }),
      { id: "gid://shopify/RefundLineItem/95001", ...refundLine(94001, 1, "50.00", "5.00"), __parentId: "gid://shopify/Refund/93001" },
      // Partial quantity refund 21.76: one unit of three and its share of the tax. The line items arrive inline.
      order(2002, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("65.28"), totalTaxSet: money("5.28"), transactions: [sale(92002, "65.28")],
        refunds: [{ id: "gid://shopify/Refund/93002", createdAt: "2026-10-02T10:00:00Z", totalRefundedSet: money("21.76"), refundLineItems: { nodes: [refundLine(94002, 1, "20.00", "1.76")] } }] }),
      line(94002, 2002, "Canvas Tote", 3, "20.00", { taxLines: tax("5.28") }),
      // Shipping-only refund 22.00, of which 2.00 is the shipping's tax.
      order(2003, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("55.00"), totalShippingPriceSet: money("20.00"), totalTaxSet: money("5.00"),
        shippingLine: { title: "Standard" }, transactions: [sale(92003, "55.00")],
        refunds: [{ id: "gid://shopify/Refund/93003", createdAt: "2026-10-02T10:00:00Z", totalRefundedSet: money("22.00"), refundShippingLines: { nodes: [refundShipping("20.00", "2.00")] } }] }),
      line(94003, 2003, "Wool Cap", 1, "30.00", { taxLines: tax("3.00") }),
      // Three refunds in turn: 11 for an item, 11 for another, 2 of goodwill. Listed out of order: their order is their creation time.
      order(2004, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("33.00"), transactions: [sale(92004, "33.00")],
        refunds: [
          { id: "gid://shopify/Refund/93043", createdAt: "2026-10-04T10:00:00Z", note: "goodwill", totalRefundedSet: money("2.00") },
          { id: "gid://shopify/Refund/93041", createdAt: "2026-10-02T10:00:00Z", totalRefundedSet: money("11.00"), refundLineItems: { nodes: [refundLine(94004, 1, "11.00", "0.00")] } },
          { id: "gid://shopify/Refund/93042", createdAt: "2026-10-03T10:00:00Z", totalRefundedSet: money("11.00"), refundLineItems: { nodes: [refundLine(94004, 1, "11.00", "0.00")] } },
        ] }),
      line(94004, 2004, "Enamel Pin", 3, "11.00"),
      // A goodwill refund names no line: it stays an amount (Shopify: netPayment 55 -> 50, currentTotal stays 55).
      order(2005, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("55.00"), transactions: [sale(92005, "55.00")],
        refunds: [{ id: "gid://shopify/Refund/93005", createdAt: "2026-10-02T10:00:00Z", note: "goodwill", totalRefundedSet: money("5.00") }] }),
      line(94005, 2005, "Linen Shirt", 1, "55.00"),
    ]);
  });
  after(async () => { await s.dropAll(); });

  const refundsOf = (name: string) => s.t_pool_rows(`select f.amount_minor::text amount, f.shipping_minor::text shipping, f.tax_minor::text tax, f.write_seq::text seq,
      (select coalesce(json_agg(json_build_object('quantity', rl.quantity, 'subtotal', rl.subtotal_minor::text, 'tax', rl.tax_minor::text, 'amount', rl.amount_minor::text)), '[]')
         from base.cm__refund_lines rl where rl.org_id = f.org_id and rl.refund_id = f.id) lines
    from base.cm__refunds f join base.cm__orders o on o.org_id = f.org_id and o.id = f.order_id
    where o.org_id = $1 and o.display_name = $2 order by f.created_at`, [s.orgId, name]);

  test("a full refund gives back the item, its tax, the shipping and the shipping's tax", async () => {
    const [r] = await refundsOf("#2001");
    assert.deepEqual({ ...r, seq: null }, { amount: "7700", shipping: "2000", tax: "700", seq: null, lines: [{ quantity: 1, subtotal: "5000", tax: "500", amount: "5000" }] });
  });

  test("a partial quantity refund names the one unit and its share of the tax", async () => {
    const [r] = await refundsOf("#2002");
    assert.deepEqual({ ...r, seq: null }, { amount: "2176", shipping: "0", tax: "176", seq: null, lines: [{ quantity: 1, subtotal: "2000", tax: "176", amount: "2000" }] });
  });

  test("a shipping-only refund is shipping and its tax, no item", async () => {
    const [r] = await refundsOf("#2003");
    assert.deepEqual({ ...r, seq: null }, { amount: "2200", shipping: "2000", tax: "200", seq: null, lines: [] });
  });

  test("three refunds keep their lines, the goodwill one stays an amount, and they are numbered in the order they were made", async () => {
    const rows = await refundsOf("#2004");
    assert.deepEqual(rows.map((r) => [r.amount, r.lines]), [
      ["1100", [{ quantity: 1, subtotal: "1100", tax: "0", amount: "1100" }]],
      ["1100", [{ quantity: 1, subtotal: "1100", tax: "0", amount: "1100" }]],
      ["200", []],
    ]);
    const seqs = rows.map((r) => BigInt(String(r.seq)));
    assert.ok(seqs[0] < seqs[1] && seqs[1] < seqs[2], `write_seq follows the refunds' creation: ${seqs.join(", ")}`);
    const o = await s.one<{ captured: string; refunded: string }>("select captured_minor::text captured, refunded_minor::text refunded from base.cm__orders where org_id = $1 and display_name = '#2004'", [s.orgId]);
    assert.deepEqual(o, { captured: "3300", refunded: "2400" }, "net payment 9.00");
  });

  test("a goodwill refund names no line and no shipping", async () => {
    const [r] = await refundsOf("#2005");
    assert.deepEqual({ ...r, seq: null }, { amount: "500", shipping: "0", tax: "0", seq: null, lines: [] });
  });

  test("the sales report takes refunded shipping off shipping, refunded tax off taxes, and refunded units off units", async () => {
    const report = await salesOverTime(s.db, s.orgId, ALL_TIME);
    const t = report.totals;
    // Gross 50 + 60 + 30 + 33 + 55. Returns: 50, 20, 0, 11 + 11 + 2, 5. Shipping 20 + 20 placed, both refunded. Taxes 7 + 5.28 + 5 placed, 7 + 1.76 + 2 refunded.
    assert.deepEqual({ gross: t.gross_sales, returns: t.returns, shipping: t.shipping_charges, taxes: t.taxes },
      { gross: 22800, returns: 9900, shipping: 0, taxes: 652 });
    const semantic = await salesOverTimeSemantic(s.db, s.orgId, ALL_TIME);
    assert.equal(semantic.totals.units_sold, 5, "1 - 1, 3 - 1, 1, 3 - 2 and 1 units");
  });

  test("every money invariant holds: a refund line's amount is the merchandise it gave back, before tax", async () => {
    assert.deepEqual(await violations(s), []);
  });
});

describe("a fully refunded imported order nets to zero in sales by product (round 2 review repro)", () => {
  let s: MockShop;
  before(async () => {
    s = await mockShop("imp");
    // 2 x 30.00 with 6.00 tax, shipping 10.00 with 1.00 tax: total 77.00, all of it refunded.
    await importBulk(s, [
      order(2301, { displayFinancialStatus: "REFUNDED", totalPriceSet: money("77.00"), totalShippingPriceSet: money("10.00"), totalTaxSet: money("7.00"),
        shippingLine: { title: "Standard" }, transactions: [sale(92301, "77.00")],
        refunds: [{ id: "gid://shopify/Refund/93301", createdAt: "2026-10-02T10:00:00Z", totalRefundedSet: money("77.00"),
          refundLineItems: { nodes: [refundLine(94301, 2, "60.00", "6.00")] }, refundShippingLines: { nodes: [refundShipping("10.00", "1.00")] } }] }),
      line(94301, 2301, "Rain Shell", 2, "30.00", { taxLines: tax("6.00") }),
    ]);
  });
  after(async () => { await s.dropAll(); });

  test("returns are the 60.00 of merchandise in both reports, net sales 0, and every invariant holds", async () => {
    const byProduct = await salesByProduct(s.db, s.orgId, ALL_TIME, "product");
    assert.deepEqual({ gross: byProduct.totals.gross_sales, returns: byProduct.totals.returns, net: byProduct.totals.net_sales }, { gross: 6000, returns: 6000, net: 0 });
    const overTime = await salesOverTime(s.db, s.orgId, ALL_TIME);
    assert.deepEqual({ returns: overTime.totals.returns, net: overTime.totals.net_sales }, { returns: 6000, net: 0 });
    assert.deepEqual(await violations(s), []);
  });
});

describe("imported gift card lines are no sale (oracle bug 2)", () => {
  let s: MockShop;
  before(async () => {
    s = await mockShop("img");
    await importBulk(s, [
      order(2101, { displayFinancialStatus: "PAID", totalPriceSet: money("95.00"), transactions: [sale(92101, "95.00")] }),
      line(94101, 2101, "Gift Card", 1, "50.00", { isGiftCard: true }),
      line(94102, 2101, "Gift Card", 1, "25.00", { isGiftCard: true }),
      line(94103, 2101, "Stoneware Mug", 1, "20.00", { isGiftCard: false }),
    ]);
  });
  after(async () => { await s.dropAll(); });

  test("the order lines carry Shopify's isGiftCard", async () => {
    const rows = await s.t_pool_rows(`select l.unit_price_minor::text price, l.is_gift_card gift from base.cm__order_lines l join base.cm__orders o on o.org_id = l.org_id and o.id = l.order_id
      where o.org_id = $1 and o.display_name = '#2101' order by l.shopify_line_position`, [s.orgId]);
    assert.deepEqual(rows, [{ price: "5000", gift: true }, { price: "2500", gift: true }, { price: "2000", gift: false }]);
  });

  test("gross sales leave the 50.00 and 25.00 gift cards out", async () => {
    const report = await salesOverTime(s.db, s.orgId, ALL_TIME);
    assert.equal(report.totals.gross_sales, 2000);
  });

  test("every money invariant holds", async () => {
    assert.deepEqual(await violations(s), []);
  });
});

describe("an imported order's captured amount is what its payments took (oracle bug 4)", () => {
  let s: MockShop;
  before(async () => {
    s = await mockShop("imc");
    // 18.00, 25.00 and 12.50 at 15% off each line: Shopify rounds per line, 2.70 + 3.75 + 1.87 = 8.32. Total 59.32, paid 59.31.
    const off = (amount: string) => ({ discountAllocations: [{ allocatedAmountSet: money(amount) }] });
    await importBulk(s, [
      order(2201, { displayFinancialStatus: "PAID", totalPriceSet: money("59.32"), totalOutstandingSet: money("0.01"), totalDiscountsSet: money("8.32"),
        totalShippingPriceSet: money("12.14"), shippingLine: { title: "Standard" }, transactions: [sale(92201, "59.31")] }),
      line(94201, 2201, "Notebook", 1, "18.00", off("2.70")),
      line(94202, 2201, "Desk Lamp", 1, "25.00", off("3.75")),
      line(94203, 2201, "Pencil Set", 1, "12.50", off("1.87")),
      // Captured above the total: sales of 100.00 on an 80.00 order, 20.00 of it given back. The balance is right; nothing is a sale of 80.00.
      order(2202, { displayFinancialStatus: "PAID", totalPriceSet: money("80.00"), transactions: [sale(92202, "100.00")],
        refunds: [{ id: "gid://shopify/Refund/93202", createdAt: "2026-10-02T10:00:00Z", totalRefundedSet: money("20.00") }] }),
      line(94204, 2202, "Wall Clock", 1, "80.00"),
    ]);
  });
  after(async () => { await s.dropAll(); });

  test("captured is the successful sale, and the outstanding cent stays outstanding", async () => {
    const o = await s.one<Row>(`select total_minor::text total, captured_minor::text captured, refunded_minor::text refunded, discount_minor::text discount,
      (select coalesce(sum(t.amount_minor), 0)::text from base.cm__payment_transactions t where t.org_id = o.org_id and t.order_id = o.id and t.kind = 'sale') paid
      from base.cm__orders o where org_id = $1 and display_name = '#2201'`, [s.orgId]);
    assert.deepEqual(o, { total: "5932", captured: "5931", refunded: "0", discount: "832", paid: "5931" });
  });

  test("Shopify's per-line discounts are kept as Shopify rounded them", async () => {
    const rows = await s.t_pool_rows(`select l.discount_minor::text discount from base.cm__order_lines l join base.cm__orders o on o.org_id = l.org_id and o.id = l.order_id
      where o.org_id = $1 and o.display_name = '#2201' order by l.shopify_line_position`, [s.orgId]);
    assert.deepEqual(rows.map((r) => r.discount), ["270", "375", "187"]);
  });

  test("an imported order whose payments do not equal its total breaks no invariant: no cent is invented, none is held", async () => {
    const o = await s.one<Row>("select captured_minor::text captured, refunded_minor::text refunded, hold_reason from base.cm__orders where org_id = $1 and display_name = '#2202'", [s.orgId]);
    assert.deepEqual(o, { captured: "10000", refunded: "2000", hold_reason: null });
    assert.deepEqual(await violations(s), []);
  });
});

describe("an imported refund's tax is what it paid, and an included tax comes out of its shipping (Codex review #1, #2)", () => {
  let s: MockShop;
  before(async () => {
    s = await mockShop("imt");
    await importBulk(s, [
      // Capped: an item of 1.00 with 0.80 tax, of which the refund gave back 0.01 only. The 0.01 is tax first: no merchandise came back.
      order(2401, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("1.80"), totalTaxSet: money("0.80"), transactions: [sale(92401, "1.80")],
        refunds: [{ id: "gid://shopify/Refund/93401", createdAt: "2026-10-02T10:00:00Z", totalRefundedSet: money("0.01"), refundLineItems: { nodes: [refundLine(94401, 1, "1.00", "0.80")] } }] }),
      line(94401, 2401, "Bookmark", 1, "1.00", { taxLines: tax("0.80") }),
      // Tax-included: a 120.00 item with 20.00 tax inside, shipping 12.00 with 2.00 tax inside; only the 12.00 shipping is refunded.
      order(2402, { processedAt: "2026-11-01T10:00:00Z", displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("132.00"),
        totalShippingPriceSet: money("12.00"), totalTaxSet: money("22.00"), transactions: [sale(92402, "132.00")],
        shippingLines: { nodes: [{ title: "Standard", originalPriceSet: money("12.00"), discountedPriceSet: money("12.00"), taxLines: tax("2.00") }] },
        refunds: [{ id: "gid://shopify/Refund/93402", createdAt: "2026-11-02T10:00:00Z", totalRefundedSet: money("12.00"), refundShippingLines: { nodes: [refundShipping("12.00", "2.00")] } }] }),
      line(94402, 2402, "Wool Throw", 1, "120.00", { taxLines: tax("20.00") }),
      // Tax-included: the same item refunded whole. Shopify's refund subtotal 120.00 holds the 20.00 tax.
      order(2403, { processedAt: "2026-11-01T10:00:00Z", displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("120.00"),
        totalTaxSet: money("20.00"), transactions: [sale(92403, "120.00")],
        refunds: [{ id: "gid://shopify/Refund/93403", createdAt: "2026-11-02T10:00:00Z", totalRefundedSet: money("120.00"), refundLineItems: { nodes: [refundLine(94403, 1, "120.00", "20.00")] } }] }),
      line(94403, 2403, "Wool Throw", 1, "120.00", { taxLines: tax("20.00") }),
    ]);
  });
  after(async () => { await s.dropAll(); });

  const refundOf = (name: string) => s.one<Row>(`select f.amount_minor::text amount, f.shipping_minor::text shipping, f.tax_minor::text tax,
      (select coalesce(json_agg(json_build_object('subtotal', rl.subtotal_minor::text, 'tax', rl.tax_minor::text, 'amount', rl.amount_minor::text)), '[]')
         from base.cm__refund_lines rl where rl.org_id = f.org_id and rl.refund_id = f.id) lines
    from base.cm__refunds f join base.cm__orders o on o.id = f.order_id where f.org_id = $1 and o.display_name = $2`, [s.orgId, name]);

  test("a refund of 0.01 on a taxed line is 0.01 of tax on the line and on the refund, and no merchandise", async () => {
    assert.deepEqual(await refundOf("#2401"), { amount: "1", shipping: "0", tax: "1", lines: [{ subtotal: "100", tax: "1", amount: "0" }] });
  });

  test("a tax-included shipping refund of 12.00 is shipping 10.00 and tax 2.00; the report's shipping nets to 0 and its taxes to 20.00", async () => {
    assert.deepEqual(await refundOf("#2402"), { amount: "1200", shipping: "1000", tax: "200", lines: [] });
    const t = (await salesOverTime(s.db, s.orgId, { from: "2026-11-01", to: "2026-11-30", interval: "total", timezone: "UTC" })).totals;
    assert.deepEqual({ gross: t.gross_sales, shipping: t.shipping_charges, taxes: t.taxes }, { gross: 20000, shipping: 0, taxes: 2000 });
  });

  test("a tax-included item refund stores the item's subtotal without the tax inside it", async () => {
    assert.deepEqual(await refundOf("#2403"), { amount: "12000", shipping: "0", tax: "2000", lines: [{ subtotal: "10000", tax: "2000", amount: "10000" }] });
  });

  test("every money invariant holds", async () => {
    assert.deepEqual(await violations(s), []);
  });
});

describe("an imported order whose tax is in the shipping only previews its refunds as Shopify would (Codex review #3)", () => {
  let s: MockShop;
  before(async () => {
    s = await mockShop("imv");
    await importBulk(s, [
      // A tax-free 100.00 item and 12.00 freight with 2.00 VAT inside it: total 112.00.
      order(2501, { displayFinancialStatus: "PAID", taxesIncluded: true, totalPriceSet: money("112.00"), totalShippingPriceSet: money("12.00"), totalTaxSet: money("2.00"),
        transactions: [sale(92501, "112.00")],
        shippingLines: { nodes: [{ title: "Freight", originalPriceSet: money("12.00"), discountedPriceSet: money("12.00"), taxLines: tax("2.00") }] } }),
      line(94501, 2501, "Oak Stool", 1, "100.00"),
      // VAT on the item and the freight: 120.00 with 20.00 inside, 12.00 with 2.00 inside.
      order(2502, { displayFinancialStatus: "PAID", taxesIncluded: true, totalPriceSet: money("132.00"), totalShippingPriceSet: money("12.00"), totalTaxSet: money("22.00"),
        transactions: [sale(92502, "132.00")],
        shippingLines: { nodes: [{ title: "Freight", originalPriceSet: money("12.00"), discountedPriceSet: money("12.00"), taxLines: tax("2.00") }] } }),
      line(94502, 2502, "Wool Throw", 1, "120.00", { taxLines: tax("20.00") }),
      // 2 x 28.00 with 9.33 VAT inside: without the tax a unit is 23.335, stored as 23.34 less a cent; Shopify's price is 28.00 and no discount.
      order(2503, { displayFinancialStatus: "PAID", taxesIncluded: true, totalPriceSet: money("56.00"), totalTaxSet: money("9.33"), transactions: [sale(92503, "56.00")] }),
      line(94503, 2503, "Story Mug", 2, "28.00", { taxLines: tax("9.33") }),
    ]);
  });
  after(async () => { await s.dropAll(); });

  test("the shipping-only preview offers the 12.00 freight with its tax; the item-only preview offers the 100.00 item", async () => {
    const o = await s.one<{ id: string; line: string }>("select o.id, l.id line from base.cm__orders o join base.cm__order_lines l on l.order_id = o.id where o.org_id = $1 and o.display_name = '#2501'", [s.orgId]);
    const shipping = (await suggestRefund(s.db, s.orgId, o.id, { shipping: { fullRefund: true } })).suggestedRefund;
    assert.deepEqual({ amount: shipping.amountMinor, shipping: shipping.shipping.amountMinor, tax: shipping.shipping.taxMinor }, { amount: "1200", shipping: "1000", tax: "200" });
    const item = (await suggestRefund(s.db, s.orgId, o.id, { refundLineItems: [{ lineItemId: o.line, quantity: 1, restockType: "NO_RESTOCK", locationId: null }] })).suggestedRefund;
    assert.deepEqual({ amount: item.amountMinor, tax: item.totalTaxMinor }, { amount: "10000", tax: "0" });
  });

  test("orders/create of a tax-included order prices its lines and freight with their tax inside, as Shopify does (Codex review #4)", async () => {
    const created = async (name: string) => {
      const { legacy } = await s.one<{ legacy: string }>("select legacy_id::text legacy from base.cm__orders where org_id = $1 and display_name = $2", [s.orgId, name]);
      const p = await renderPayload({ db: s.db, orgId: s.orgId, topic: "orders/create", shopDomain: "imv.myshopify.com", metafieldNamespaces: [], at: new Date() }, { id: legacy }) as Row & {
        line_items: Row[]; shipping_lines: Row[] };
      return { taxesIncluded: p.taxes_included, lines: p.line_items.map((l) => [l.quantity, l.price, l.total_discount]), freight: p.shipping_lines.map((l) => l.price),
        lineItems: p.total_line_items_price, subtotal: p.subtotal_price, shipping: (p.total_shipping_price_set as { shop_money: { amount: string } }).shop_money.amount,
        discounts: p.total_discounts, tax: p.total_tax, total: p.total_price };
    };
    assert.deepEqual(await created("#2501"), { taxesIncluded: true, lines: [[1, "100.00", "0.00"]], freight: ["12.00"], lineItems: "100.00", subtotal: "100.00",
      shipping: "12.00", discounts: "0.00", tax: "2.00", total: "112.00" });
    assert.deepEqual(await created("#2502"), { taxesIncluded: true, lines: [[1, "120.00", "0.00"]], freight: ["12.00"], lineItems: "120.00", subtotal: "120.00",
      shipping: "12.00", discounts: "0.00", tax: "22.00", total: "132.00" });
    // 46.67 without tax is not whole cents over 2 units: two rows (23.34 and 23.33), each 28.00 with its tax (Codex IMPREV2 #1).
    assert.deepEqual(await created("#2503"), { taxesIncluded: true, lines: [[1, "28.00", "0.00"], [1, "28.00", "0.00"]], freight: [], lineItems: "56.00", subtotal: "56.00",
      shipping: "0.00", discounts: "0.00", tax: "9.33", total: "56.00" });
  });

  test("the order stores its shipping's tax, and every money invariant holds", async () => {
    assert.deepEqual(await s.one<Row>("select shipping_minor::text shipping, shipping_tax_minor::text \"shippingTax\", tax_minor::text tax from base.cm__orders where org_id = $1 and display_name = '#2501'", [s.orgId]),
      { shipping: "1000", shippingTax: "200", tax: "200" });
    assert.deepEqual(await violations(s), []);
  });
});

describe("an imported line Shopify calls no gift card is a sale, whatever product its SKU names now (Codex review #6)", () => {
  let s: MockShop;
  before(async () => {
    s = await mockShop("imw");
    const currency = await currencyOf(s);
    // The destination catalogue's SKU GC-25 is now a gift card.
    const productId = randomUUIDv7();
    await s.db.insert(products).values({ orgId: s.orgId, id: productId, legacyId: 2600n, handle: "card", title: "Gift card", isGiftCard: true });
    await s.db.insert(variants).values({ orgId: s.orgId, id: randomUUIDv7(), legacyId: 2601n, productId, title: "25", position: 1, priceMinor: 2500n, currency,
      sku: "GC-25", inventoryTracked: false, requiresShipping: false });
    await importBulk(s, [
      // Shopify said: no gift card. It is a 25.00 sale.
      order(2601, { displayFinancialStatus: "PAID", totalPriceSet: money("25.00"), transactions: [sale(92601, "25.00")] }),
      line(94601, 2601, "Poster", 1, "25.00", { sku: "GC-25", isGiftCard: false }),
      // The file does not say: the line's product decides, as for a line sold here. It is a gift card.
      order(2602, { displayFinancialStatus: "PAID", totalPriceSet: money("25.00"), transactions: [sale(92602, "25.00")] }),
      line(94602, 2602, "Gift card", 1, "25.00", { sku: "GC-25" }),
    ]);
  });
  after(async () => { await s.dropAll(); });

  test("gross and total sales count the 25.00 Shopify sold as goods, and not the 25.00 card its product says it is", async () => {
    const t = (await salesOverTime(s.db, s.orgId, ALL_TIME)).totals;
    assert.deepEqual({ gross: t.gross_sales, total: t.total_sales }, { gross: 2500, total: 2500 });
    const lines = await s.t_pool_rows("select o.display_name name, l.is_gift_card gift from base.cm__order_lines l join base.cm__orders o on o.id = l.order_id where l.org_id = $1 order by 1", [s.orgId]);
    assert.deepEqual(lines, [{ name: "#2601", gift: false }, { name: "#2602", gift: null }]);
  });

  test("every money invariant holds", async () => {
    assert.deepEqual(await violations(s), []);
  });
});

describe("a bulk RefundShippingLine child keeps its refunded shipping through the oracle's anonymizer (Codex review #7)", () => {
  // A 20.00 order: a 15.00 item and 5.00 freight; the 5.00 freight is refunded, the refund's shipping a bulk child line.
  const rows = (n: number, typename: boolean): Row[] => [
    order(n, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("20.00"), totalShippingPriceSet: money("5.00"), shippingLine: { title: "Freight" },
      transactions: [sale(n + 90000, "20.00")], refunds: [{ id: `gid://shopify/Refund/${n + 91000}`, createdAt: "2026-10-02T10:00:00Z", totalRefundedSet: money("5.00") }] }),
    line(n + 92000, n, "Wall Hook", 1, "15.00"),
    { ...(typename ? { __typename: "RefundShippingLine" } : {}), id: `gid://shopify/RefundShippingLine/${n + 93000}`, __parentId: `gid://shopify/Refund/${n + 91000}`,
      ...refundShipping("5.00", "0.00") },
  ];
  const anonymized = (text: string) => {
    const files = [{ name: "orders.jsonl", format: "jsonl" as const, records: text.split("\n").map((l) => JSON.parse(l)) }];
    return anonymizeExport(files, { salt: Buffer.alloc(32, 7) }).files[0].records.map((r) => JSON.stringify(r)).join("\n");
  };
  const cases = [
    { name: "raw, with __typename", n: 2701, typename: true, anon: false }, { name: "raw, without __typename", n: 2702, typename: false, anon: false },
    { name: "anonymized, with __typename", n: 2703, typename: true, anon: true }, { name: "anonymized, without __typename", n: 2704, typename: false, anon: true },
  ];
  for (const c of cases) {
    test(`${c.name}: the reader, the governed import and the sales report all hold 5.00 of refunded shipping`, async () => {
      const s = await mockShop(`imx${c.n % 10}`);
      try {
        const currency = await currencyOf(s);
        const raw = bulkText(rows(c.n, c.typename), currency);
        const text = c.anon ? anonymized(raw) : raw;
        const { drafts } = readInputs({ bulk: ["orders.jsonl"] }, currency, () => text);
        assert.deepEqual(drafts.orders.map((o) => (o.body as { refunds: { shippingMinor?: number }[] }).refunds.map((r) => r.shippingMinor)), [[500]]);
        await importBulk(s, text);
        assert.deepEqual(await s.t_pool_rows("select shipping_minor::text shipping, (select count(*)::int from base.cm__refund_lines rl where rl.refund_id = f.id) lines from base.cm__refunds f where f.org_id = $1", [s.orgId]),
          [{ shipping: "500", lines: 0 }]);
        const t = (await salesOverTime(s.db, s.orgId, ALL_TIME)).totals;
        assert.deepEqual({ gross: t.gross_sales, returns: t.returns, shipping: t.shipping_charges }, { gross: 1500, returns: 0, shipping: 0 });
        assert.deepEqual(await violations(s), []);
      } finally { await s.dropAll(); }
    });
  }
});

describe("a tax-included order stored as Shopify listed it counts its tax once", () => {
  // Its tax lines do not rebuild its total, so its prices keep the tax inside them: no tax is split out of its lines, shipping or refunds.
  let s: MockShop;
  const refund = (id: number, amount: string, fields: Row = {}) => ({ id: `gid://shopify/Refund/${id}`, createdAt: "2026-11-02T10:00:00Z", totalRefundedSet: money(amount), ...fields });
  before(async () => {
    s = await mockShop("imy");
    await importBulk(s, [
      // A: a 120.00 item with 20.00 VAT inside and a 5.00 tip the importer does not read: total 125.00, tax 20.00. Not refunded.
      order(2801, { displayFinancialStatus: "PAID", taxesIncluded: true, totalPriceSet: money("125.00"), totalTaxSet: money("20.00"), totalTipReceivedSet: money("5.00"),
        transactions: [sale(92801, "125.00")] }),
      line(94801, 2801, "Throw", 1, "120.00", { taxLines: tax("20.00") }),
      // A again, the item refunded: 120.00 back, 20.00 of it tax.
      order(2802, { displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("125.00"), totalTaxSet: money("20.00"), totalTipReceivedSet: money("5.00"),
        transactions: [sale(92802, "125.00")], refunds: [refund(93802, "120.00", { refundLineItems: { nodes: [refundLine(94802, 1, "120.00", "20.00")] } })] }),
      line(94802, 2802, "Throw B", 1, "120.00", { taxLines: tax("20.00") }),
      // B: the same item, 12.00 taxed freight whose tax lines the file does not hold: tax 22.00, total 132.00. All refunded.
      order(2803, { displayFinancialStatus: "REFUNDED", taxesIncluded: true, totalPriceSet: money("132.00"), totalShippingPriceSet: money("12.00"), totalTaxSet: money("22.00"),
        shippingLine: { title: "Standard" }, transactions: [sale(92803, "132.00")],
        refunds: [refund(93803, "132.00", { refundLineItems: { nodes: [refundLine(94803, 1, "120.00", "20.00")] }, refundShippingLines: { nodes: [refundShipping("12.00", "2.00")] } })] }),
      line(94803, 2803, "Throw C", 1, "120.00", { taxLines: tax("20.00") }),
      // A with 12.00 freight whose 2.00 tax lines the file holds: the tip still keeps the tax lines from rebuilding the 137.00 total.
      order(2804, { processedAt: "2026-12-01T10:00:00Z", displayFinancialStatus: "PAID", taxesIncluded: true, totalPriceSet: money("137.00"), totalShippingPriceSet: money("12.00"),
        totalTaxSet: money("22.00"), totalTipReceivedSet: money("5.00"), transactions: [sale(92804, "137.00")],
        shippingLines: { nodes: [{ title: "Freight", originalPriceSet: money("12.00"), discountedPriceSet: money("12.00"), taxLines: tax("2.00") }] } }),
      line(94804, 2804, "Throw D", 1, "120.00", { taxLines: tax("20.00") }),
    ]);
  });
  after(async () => { await s.dropAll(); });

  // Its lines keep the tax Shopify states inside their prices (Codex IMPREV6 #5: round 9 stored 0, so a tip took a taxable item's tax away); the
  // order's tax is still what its lines and freight leave of its total, so it is counted once.
  test("the order keeps Shopify's prices: its lines keep the tax inside them and it names no shipping tax", async () => {
    const rows = await s.t_pool_rows(`select o.display_name name, o.taxes_included "taxOut", o.shipping_tax_minor::text "shippingTax",
        (select json_agg(json_build_object('unit', l.unit_price_minor::text, 'tax', l.tax_minor::text)) from base.cm__order_lines l where l.order_id = o.id) lines,
        o.attributes @> '[{"key":"taxes_included","value":"true"}]' "saysIncluded"
      from base.cm__orders o where o.org_id = $1 order by o.number`, [s.orgId]);
    assert.deepEqual(rows, [2801, 2802, 2803, 2804].map((n) => ({ name: `#${n}`, taxOut: false, shippingTax: null, lines: [{ unit: "12000", tax: "2000" }], saysIncluded: true })));
  });

  // A refund line keeps the tax it states apart from its subtotal, as the order's own refunds do (Codex IMPREV6 #5); the refund's own tax stays 0,
  // within the order's, and its line gives back 120.00 all the same.
  test("a refund gives back the subtotal and the line tax Shopify states, and no refund tax beyond the order's", async () => {
    const rows = await s.t_pool_rows(`select o.display_name name, f.shipping_minor::text shipping, f.tax_minor::text tax,
        (select json_agg(json_build_object('subtotal', rl.subtotal_minor::text, 'tax', rl.tax_minor::text, 'amount', rl.amount_minor::text)) from base.cm__refund_lines rl where rl.refund_id = f.id) lines
      from base.cm__refunds f join base.cm__orders o on o.id = f.order_id where f.org_id = $1 order by o.number`, [s.orgId]);
    assert.deepEqual(rows, [
      { name: "#2802", shipping: "0", tax: "0", lines: [{ subtotal: "10000", tax: "2000", amount: "10000" }] },
      { name: "#2803", shipping: "1200", tax: "0", lines: [{ subtotal: "10000", tax: "2000", amount: "10000" }] },
    ]);
  });

  test("orders/create prices the item at Shopify's 120.00, once", async () => {
    const { legacy } = await s.one<{ legacy: string }>("select legacy_id::text legacy from base.cm__orders where org_id = $1 and display_name = '#2801'", [s.orgId]);
    const p = await renderPayload({ db: s.db, orgId: s.orgId, topic: "orders/create", shopDomain: "imy.myshopify.com", metafieldNamespaces: [], at: new Date() }, { id: legacy }) as Row & { line_items: Row[] };
    assert.deepEqual({ taxesIncluded: p.taxes_included, lines: p.line_items.map((l) => l.price), lineItems: p.total_line_items_price, subtotal: p.subtotal_price,
      current: p.current_subtotal_price, total: p.total_price },
      { taxesIncluded: true, lines: ["120.00"], lineItems: "120.00", subtotal: "120.00", current: "120.00", total: "125.00" });
  });

  test("the sales report keeps one item sold and the tax once, and every money invariant holds", async () => {
    const t = (await salesOverTime(s.db, s.orgId, { ...ALL_TIME, to: "2026-11-30" })).totals;
    assert.deepEqual({ net: t.net_sales, taxes: t.taxes }, { net: 12000, taxes: 1000 });
    assert.deepEqual(await violations(s), []);
  });
});

describe("the imported-order exemption leaves the rest of financial_status_matches_money's paid and refunded arms", () => {
  let s: MockShop;
  before(async () => {
    s = await mockShop("imz", { isolated: true });
    await importBulk(s, [
      order(2901, { displayFinancialStatus: "PAID", totalPriceSet: money("10.00"), transactions: [sale(92901, "10.00")] }),
      line(94901, 2901, "Coaster", 1, "10.00"),
      order(2902, { displayFinancialStatus: "PAID", totalPriceSet: money("10.00"), transactions: [sale(92902, "10.00")] }),
      line(94902, 2902, "Coaster", 1, "10.00"),
    ]);
  });
  after(async () => { await s.dropAll(); });

  test("an imported paid order with money refunded, and an imported refunded order with nothing refunded, still break it", async () => {
    assert.deepEqual(await violations(s), []);
    await s.t_pool_rows("update base.cm__orders set refunded_minor = 100 where org_id = $1 and display_name = '#2901'", [s.orgId]);
    await s.t_pool_rows("update base.cm__orders set financial_status = 'refunded' where org_id = $1 and display_name = '#2902'", [s.orgId]);
    const found = (await violations(s)).filter((v) => v.invariant === "financial_status_matches_money").map((v) => v.ref).sort();
    assert.deepEqual(found, ["#2901", "#2902"]);
  });
});

/** The orders/create payload of an order, by its name. */
async function orderCreated(s: MockShop, name: string) {
  const { legacy } = await s.one<{ legacy: string }>("select legacy_id::text legacy from base.cm__orders where org_id = $1 and display_name = $2", [s.orgId, name]);
  return await renderPayload({ db: s.db, orgId: s.orgId, topic: "orders/create", shopDomain: "x.myshopify.com", metafieldNamespaces: [], at: new Date() }, { id: legacy }) as Row & {
    line_items: (Row & { discount_allocations: { amount: string }[] })[]; discount_applications: Row[]; discount_codes: Row[] };
}

describe("a tax-included line whose price without tax is not whole cents a unit gets no invented discount (Codex IMPREV2 #1)", () => {
  let s: MockShop;
  const day = (d: string) => ({ from: d, to: d, interval: "total", timezone: "UTC" }) as const;
  before(async () => {
    s = await mockShop("ina");
    await importBulk(s, [
      // 100 units at 0.03 with 0.50 VAT inside, no discount: 2.50 of goods, 2.5 cents a unit.
      order(3001, { processedAt: "2026-10-01T10:00:00Z", displayFinancialStatus: "PAID", taxesIncluded: true, totalPriceSet: money("3.00"), totalTaxSet: money("0.50"),
        transactions: [sale(93001, "3.00")] }),
      line(95001, 3001, "Sticker", 100, "0.03", { taxLines: tax("0.50") }),
      // 10,000 units: 250.00 of goods and 50.00 VAT.
      order(3002, { processedAt: "2026-10-02T10:00:00Z", displayFinancialStatus: "PAID", taxesIncluded: true, totalPriceSet: money("300.00"), totalTaxSet: money("50.00"),
        transactions: [sale(93002, "300.00")] }),
      line(95002, 3002, "Sticker", 10000, "0.03", { taxLines: tax("50.00") }),
      // 2 x 15.00 with a real 5.00 code discount: total 25.00, 4.17 VAT inside. 25.83 of goods before the discount.
      order(3003, { processedAt: "2026-10-03T10:00:00Z", displayFinancialStatus: "PAID", taxesIncluded: true, totalPriceSet: money("25.00"), totalTaxSet: money("4.17"),
        totalDiscountsSet: money("5.00"), discountCodes: ["SAVE5"], transactions: [sale(93003, "25.00")] }),
      line(95003, 3003, "Mug", 2, "15.00", { taxLines: tax("4.17"), discountAllocations: [{ allocatedAmountSet: money("5.00") }] }),
      // 100 x 0.03 again, all shipped in one fulfilment and refunded in two refunds of 50 units (1.50 each, 0.25 of it tax).
      order(3004, { processedAt: "2026-10-04T10:00:00Z", displayFinancialStatus: "REFUNDED", taxesIncluded: true, totalPriceSet: money("3.00"), totalTaxSet: money("0.50"),
        transactions: [sale(93004, "3.00")],
        fulfillments: [{ id: "gid://shopify/Fulfillment/96004", status: "SUCCESS", fulfillmentLineItems: { nodes: [{ lineItem: { id: "gid://shopify/LineItem/95004" }, quantity: 100 }] } }],
        refunds: [93041, 93042].map((id, k) => ({ id: `gid://shopify/Refund/${id}`, createdAt: `2026-10-0${5 + k}T10:00:00Z`, totalRefundedSet: money("1.50"),
          refundLineItems: { nodes: [refundLine(95004, 50, "1.50", "0.25")] } })) }),
      line(95004, 3004, "Sticker", 100, "0.03", { taxLines: tax("0.50") }),
    ]);
  });
  after(async () => { await s.dropAll(); });

  test("gross sales are the goods without tax and discounts are the source's, in the report and on the order", async () => {
    const totals = async (d: string) => { const t = (await salesOverTime(s.db, s.orgId, day(d))).totals;
      return { gross: t.gross_sales, discounts: t.discounts, net: t.net_sales, taxes: t.taxes, total: t.total_sales }; };
    assert.deepEqual(await totals("2026-10-01"), { gross: 250, discounts: 0, net: 250, taxes: 50, total: 300 });
    assert.deepEqual(await totals("2026-10-02"), { gross: 25000, discounts: 0, net: 25000, taxes: 5000, total: 30000 });
    assert.deepEqual(await totals("2026-10-03"), { gross: 2583, discounts: 500, net: 2083, taxes: 417, total: 2500 });
    const promotions = await s.t_pool_rows("select o.display_name name, d.code, d.amount_minor::text amount from base.cm__order_discounts d join base.cm__orders o on o.id = d.order_id where d.org_id = $1 order by 1", [s.orgId]);
    assert.deepEqual(promotions, [{ name: "#3003", code: "SAVE5", amount: "500" }]);
    const units = await s.t_pool_rows(`select o.display_name name, sum(l.quantity)::int units, sum(l.unit_price_minor * l.quantity)::text gross, sum(l.discount_minor)::text discount, sum(l.tax_minor)::text tax
      from base.cm__order_lines l join base.cm__orders o on o.id = l.order_id where l.org_id = $1 group by 1 order by 1`, [s.orgId]);
    assert.deepEqual(units, [{ name: "#3001", units: 100, gross: "250", discount: "0", tax: "50" }, { name: "#3002", units: 10000, gross: "25000", discount: "0", tax: "5000" },
      { name: "#3003", units: 2, gross: "2583", discount: "500", tax: "417" }, { name: "#3004", units: 100, gross: "250", discount: "0", tax: "50" }]);
  });

  test("refunds and fulfilments of a line stored as two rows are spread over its rows, each within its own worth and tax", async () => {
    const rows = await s.t_pool_rows(`select l.quantity, l.unit_price_minor::text unit, l.tax_minor::text tax,
        (select sum(rl.quantity)::int from base.cm__refund_lines rl where rl.order_line_id = l.id) refunded,
        (select sum(rl.amount_minor)::text from base.cm__refund_lines rl where rl.order_line_id = l.id) amount,
        (select sum(rl.tax_minor)::text from base.cm__refund_lines rl where rl.order_line_id = l.id) "refundTax",
        (select sum(fl.quantity)::int from base.cm__fulfillment_lines fl where fl.order_line_id = l.id) shipped
      from base.cm__order_lines l join base.cm__orders o on o.id = l.order_id where l.org_id = $1 and o.display_name = '#3004' order by l.unit_price_minor desc`, [s.orgId]);
    assert.deepEqual(rows, [{ quantity: 50, unit: "3", tax: "0", refunded: 50, amount: "150", refundTax: "0", shipped: 50 },
      { quantity: 50, unit: "2", tax: "50", refunded: 50, amount: "100", refundTax: "50", shipped: 50 }]);
  });

  test("orders/create prices every unit at Shopify's price and shows the source's discount in all four places", async () => {
    const plain = await orderCreated(s, "#3001");
    assert.deepEqual({ prices: [...new Set(plain.line_items.map((l) => l.price))], units: plain.line_items.reduce((n, l) => n + Number(l.quantity), 0),
      applications: plain.discount_applications.length, discounts: plain.total_discounts, lineItems: plain.total_line_items_price },
      { prices: ["0.03"], units: 100, applications: 0, discounts: "0.00", lineItems: "3.00" });
    const coded = await orderCreated(s, "#3003");
    const allocated = coded.line_items.flatMap((l) => l.discount_allocations).reduce((n, a) => n + Math.round(Number(a.amount) * 100), 0);
    // The code's own amount is the order discount row (5.00, the test above); the payload lists only codes of this shop's catalogue.
    assert.deepEqual({ prices: [...new Set(coded.line_items.map((l) => l.price))], allocated, total: coded.total_discounts,
      application: coded.discount_applications.map((a) => a.value), totalPrice: coded.total_price },
      { prices: ["15.00"], allocated: 500, total: "5.00", application: ["5.00"], totalPrice: "25.00" });
  });

  test("every money invariant holds", async () => {
    assert.deepEqual(await violations(s), []);
  });
});

describe("a bulk file's singular shippingLine carries its tax as the plural shippingLines do (Codex IMPREV2 #2)", () => {
  let s: MockShop;
  const freight = { title: "Freight", originalPriceSet: money("12.00"), discountedPriceSet: money("12.00"), taxLines: tax("2.00") };
  // 120.00 item with 20.00 VAT inside, 12.00 freight with 2.00 VAT inside: total 132.00.
  const vatOrder = (n: number, shipping: Row) => order(n, { displayFinancialStatus: "PAID", taxesIncluded: true, totalPriceSet: money("132.00"), totalShippingPriceSet: money("12.00"),
    totalTaxSet: money("22.00"), transactions: [sale(n + 90000, "132.00")], ...shipping });
  before(async () => {
    s = await mockShop("inb");
    await importBulk(s, [
      vatOrder(3101, { shippingLines: { nodes: [freight] } }), line(95101, 3101, "Wool Throw", 1, "120.00", { taxLines: tax("20.00") }),
      vatOrder(3102, { shippingLine: freight }), line(95102, 3102, "Wool Throw", 1, "120.00", { taxLines: tax("20.00") }),
    ]);
  });
  after(async () => { await s.dropAll(); });

  test("both shapes store the same order and lines", async () => {
    const stored = (name: string) => s.one<Row>(`select o.subtotal_minor::text subtotal, o.discount_minor::text discount, o.shipping_minor::text shipping,
        o.shipping_tax_minor::text "shippingTax", o.tax_minor::text tax, o.total_minor::text total, o.taxes_included "taxOut",
        (select json_agg(json_build_object('quantity', l.quantity, 'unit', l.unit_price_minor::text, 'discount', l.discount_minor::text, 'tax', l.tax_minor::text)) from base.cm__order_lines l where l.order_id = o.id) lines
      from base.cm__orders o where o.org_id = $1 and o.display_name = $2`, [s.orgId, name]);
    const plural = await stored("#3101");
    assert.deepEqual(plural, { subtotal: "10000", discount: "0", shipping: "1000", shippingTax: "200", tax: "2200", total: "13200", taxOut: true,
      lines: [{ quantity: 1, unit: "10000", discount: "0", tax: "2000" }] });
    assert.deepEqual(await stored("#3102"), plural);
  });

  test("orders/create of the singular shape prices the item at 120.00 and the freight at 12.00, and every invariant holds", async () => {
    const p = await orderCreated(s, "#3102");
    assert.deepEqual({ lines: p.line_items.map((l) => l.price), subtotal: p.subtotal_price, freight: (p.shipping_lines as Row[]).map((l) => l.price), total: p.total_price },
      { lines: ["120.00"], subtotal: "120.00", freight: ["12.00"], total: "132.00" });
    assert.deepEqual(await violations(s), []);
  });
});

describe("after an untaxed freight refund, an imported order's next refund preview gives the rest of the freight its own tax (Codex IMPREV2 #3)", () => {
  let s: MockShop;
  const untaxed = { title: "Courier", originalPriceSet: money("5.00"), discountedPriceSet: money("5.00"), taxLines: [] };
  // A 100.00 tax-free item and two freight lines, the first untaxed, the second with 1.00 tax; the untaxed 5.00 is refunded first.
  before(async () => {
    s = await mockShop("inc");
    await importBulk(s, [
      order(3201, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("111.00"), totalShippingPriceSet: money("10.00"), totalTaxSet: money("1.00"),
        transactions: [sale(93201, "111.00")],
        shippingLines: { nodes: [untaxed, { title: "Freight", originalPriceSet: money("5.00"), discountedPriceSet: money("5.00"), taxLines: tax("1.00") }] },
        refunds: [{ id: "gid://shopify/Refund/93211", createdAt: "2026-10-02T10:00:00Z", totalRefundedSet: money("5.00"), refundShippingLines: { nodes: [refundShipping("5.00", "0.00")] } }] }),
      line(95201, 3201, "Oak Stool", 1, "100.00"),
      // The same with the tax inside the second freight line's 6.00.
      order(3202, { displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("111.00"), totalShippingPriceSet: money("11.00"), totalTaxSet: money("1.00"),
        transactions: [sale(93202, "111.00")],
        shippingLines: { nodes: [untaxed, { title: "Freight", originalPriceSet: money("6.00"), discountedPriceSet: money("6.00"), taxLines: tax("1.00") }] },
        refunds: [{ id: "gid://shopify/Refund/93212", createdAt: "2026-10-02T10:00:00Z", totalRefundedSet: money("5.00"), refundShippingLines: { nodes: [refundShipping("5.00", "0.00")] } }] }),
      line(95202, 3202, "Oak Stool", 1, "100.00"),
    ]);
  });
  after(async () => { await s.dropAll(); });

  for (const name of ["#3201", "#3202"]) {
    test(`${name}: the rest of the freight previews at 6.00 (5.00 and its 1.00 tax), the item alone at 100.00`, async () => {
      const o = await s.one<{ id: string; line: string; refund: Row }>(`select o.id, l.id line,
          (select json_build_object('shipping', f.shipping_minor::text, 'tax', f.tax_minor::text) from base.cm__refunds f where f.order_id = o.id) refund
        from base.cm__orders o join base.cm__order_lines l on l.order_id = o.id where o.org_id = $1 and o.display_name = $2`, [s.orgId, name]);
      assert.deepEqual(o.refund, { shipping: "500", tax: "0" });
      const freight = (await suggestRefund(s.db, s.orgId, o.id, { shipping: { fullRefund: true } })).suggestedRefund;
      assert.deepEqual({ amount: freight.amountMinor, shipping: freight.shipping.amountMinor, tax: freight.shipping.taxMinor }, { amount: "600", shipping: "500", tax: "100" });
      const item = (await suggestRefund(s.db, s.orgId, o.id, { refundLineItems: [{ lineItemId: o.line, quantity: 1, restockType: "NO_RESTOCK", locationId: null }] })).suggestedRefund;
      assert.deepEqual({ amount: item.amountMinor, tax: item.totalTaxMinor }, { amount: "10000", tax: "0" });
    });
  }

  test("every money invariant holds", async () => {
    assert.deepEqual(await violations(s), []);
  });
});

describe("an imported order exported to orders/export.csv and imported again is the same order (Codex IMPREV2 #4, #5)", () => {
  let a: MockShop;
  let b: MockShop;
  const giftCatalog = async (s: MockShop) => {
    const currency = await currencyOf(s);
    const productId = randomUUIDv7();
    await s.db.insert(products).values({ orgId: s.orgId, id: productId, legacyId: 3300n, handle: "card", title: "Gift card", isGiftCard: true });
    await s.db.insert(variants).values({ orgId: s.orgId, id: randomUUIDv7(), legacyId: 3301n, productId, title: "25", position: 1, priceMinor: 2500n, currency, sku: "GC-25",
      inventoryTracked: false, requiresShipping: false });
  };
  const vatFreight = { title: "Freight", originalPriceSet: money("12.00"), discountedPriceSet: money("12.00"), taxLines: tax("2.00") };
  before(async () => {
    a = await mockShop("ind");
    b = await mockShop("ine");
    await giftCatalog(a);
    await giftCatalog(b);
    await importBulk(a, [
      // #4: a 25.00 line Shopify calls no gift card whose SKU is a gift card product here, and a 50.00 gift card with no product.
      order(3301, { processedAt: "2026-10-01T10:00:00Z", displayFinancialStatus: "PAID", totalPriceSet: money("25.00"), transactions: [sale(93301, "25.00")] }),
      line(95301, 3301, "Poster", 1, "25.00", { sku: "GC-25", isGiftCard: false }),
      order(3302, { processedAt: "2026-10-02T10:00:00Z", displayFinancialStatus: "PAID", totalPriceSet: money("50.00"), transactions: [sale(93302, "50.00")] }),
      line(95302, 3302, "Gift Card", 1, "50.00", { isGiftCard: true, requiresShipping: false }),
      // #5: tax-included 120.00 item and 12.00 freight (20.00 and 2.00 VAT inside), the freight refunded in full.
      order(3303, { processedAt: "2026-10-03T10:00:00Z", displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("132.00"),
        totalShippingPriceSet: money("12.00"), totalTaxSet: money("22.00"), transactions: [sale(93303, "132.00")], shippingLines: { nodes: [vatFreight] },
        refunds: [{ id: "gid://shopify/Refund/93313", createdAt: "2026-10-04T10:00:00Z", totalRefundedSet: money("12.00"), refundShippingLines: { nodes: [refundShipping("12.00", "2.00")] } }] }),
      line(95303, 3303, "Wool Throw", 1, "120.00", { taxLines: tax("20.00") }),
      // #5 control: tax on top, 100.00 + 10.00 tax, freight 10.00 + 1.00 tax, the freight refunded in full.
      order(3304, { processedAt: "2026-10-05T10:00:00Z", displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("121.00"), totalShippingPriceSet: money("10.00"),
        totalTaxSet: money("11.00"), transactions: [sale(93304, "121.00")],
        shippingLines: { nodes: [{ title: "Freight", originalPriceSet: money("10.00"), discountedPriceSet: money("10.00"), taxLines: tax("1.00") }] },
        refunds: [{ id: "gid://shopify/Refund/93314", createdAt: "2026-10-06T10:00:00Z", totalRefundedSet: money("11.00"), refundShippingLines: { nodes: [refundShipping("10.00", "1.00")] } }] }),
      line(95304, 3304, "Wool Throw", 1, "100.00", { taxLines: tax("10.00") }),
      // #1 in a round trip: 100 x 0.03 with 0.50 VAT inside (two stored rows), 50 units refunded.
      order(3305, { processedAt: "2026-10-07T10:00:00Z", displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("3.00"), totalTaxSet: money("0.50"),
        transactions: [sale(93305, "3.00")],
        refunds: [{ id: "gid://shopify/Refund/93315", createdAt: "2026-10-08T10:00:00Z", totalRefundedSet: money("1.50"), refundLineItems: { nodes: [refundLine(95305, 50, "1.50", "0.25")] } }] }),
      line(95305, 3305, "Sticker", 100, "0.03", { taxLines: tax("0.50") }),
      // Input A: tax-included 120.00 item (20.00 VAT inside) and a 5.00 tip, stored as listed; the item refunded.
      order(3306, { processedAt: "2026-10-09T10:00:00Z", displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("125.00"), totalTaxSet: money("20.00"),
        totalTipReceivedSet: money("5.00"), transactions: [sale(93306, "125.00")],
        refunds: [{ id: "gid://shopify/Refund/93316", createdAt: "2026-10-10T10:00:00Z", totalRefundedSet: money("120.00"), refundLineItems: { nodes: [refundLine(95306, 1, "120.00", "20.00")] } }] }),
      line(95306, 3306, "Throw", 1, "120.00", { taxLines: tax("20.00") }),
      // Input B: the same item and 12.00 taxed freight whose tax lines the file lacks (tax 22.00), stored as listed; all refunded.
      order(3307, { processedAt: "2026-10-11T10:00:00Z", displayFinancialStatus: "REFUNDED", taxesIncluded: true, totalPriceSet: money("132.00"), totalShippingPriceSet: money("12.00"),
        totalTaxSet: money("22.00"), shippingLine: { title: "Standard" }, transactions: [sale(93307, "132.00")],
        refunds: [{ id: "gid://shopify/Refund/93317", createdAt: "2026-10-12T10:00:00Z", totalRefundedSet: money("132.00"),
          refundLineItems: { nodes: [refundLine(95307, 1, "120.00", "20.00")] }, refundShippingLines: { nodes: [refundShipping("12.00", "2.00")] } }] }),
      line(95307, 3307, "Throw", 1, "120.00", { taxLines: tax("20.00") }),
      // Codex IMPREV3 #3b: a 120.00 item (20.00 VAT inside), 12.00 freight with its 2.00 VAT lines and a 5.00 tip: stored as listed. Not refunded.
      order(3308, { processedAt: "2026-10-13T10:00:00Z", displayFinancialStatus: "PAID", taxesIncluded: true, totalPriceSet: money("137.00"), totalShippingPriceSet: money("12.00"),
        totalTaxSet: money("22.00"), totalTipReceivedSet: money("5.00"), transactions: [sale(93308, "137.00")], shippingLines: { nodes: [vatFreight] } }),
      line(95308, 3308, "Throw", 1, "120.00", { taxLines: tax("20.00") }),
    ]);
    const res = await a.app.request(`/admin/v1/orgs/${a.orgId}/orders/export.csv`, { headers: { authorization: `Bearer ${a.token}` } });
    assert.equal(res.status, 200);
    const text = await res.text();
    const { drafts } = readInputs({ orders: ["orders.csv"] }, await currencyOf(b), () => text);
    assert.deepEqual(drafts.errors, []);
    const report = await runImport(drafts, { api: appApi(b.app, b.orgId, b.token), dryRun: false, by: "test", record: false });
    assert.equal(report.errors.length, 0, JSON.stringify(report.errors));
  });
  after(async () => { await a.dropAll(); await b.dropAll(); });

  const stored = (s: MockShop) => s.t_pool_rows(`select o.display_name name, o.subtotal_minor::text subtotal, o.discount_minor::text discount, o.shipping_minor::text shipping,
      o.shipping_tax_minor::text "shippingTax", o.tax_minor::text tax, o.total_minor::text total, o.taxes_included "taxOut",
      o.attributes @> '[{"key":"taxes_included","value":"true"}]' "saysIncluded",
      (select json_agg(json_build_object('quantity', l.quantity, 'unit', l.unit_price_minor::text, 'discount', l.discount_minor::text, 'tax', l.tax_minor::text, 'gift', l.is_gift_card)
         order by l.shopify_line_position, l.unit_price_minor desc) from base.cm__order_lines l where l.order_id = o.id) lines,
      (select json_agg(json_build_object('amount', f.amount_minor::text, 'shipping', f.shipping_minor::text, 'tax', f.tax_minor::text,
         'lines', (select json_agg(json_build_object('quantity', rl.quantity, 'subtotal', rl.subtotal_minor::text, 'tax', rl.tax_minor::text, 'amount', rl.amount_minor::text)
           order by rl.amount_minor desc) from base.cm__refund_lines rl where rl.refund_id = f.id)) order by f.created_at) from base.cm__refunds f where f.order_id = o.id) refunds
    from base.cm__orders o where o.org_id = $1 order by o.display_name`, [s.orgId]);

  test("the stored orders, lines (their gift card flags too) and refunds are the same in both shops", async () => {
    const before = await stored(a);
    assert.equal(before.length, 8);
    assert.deepEqual(await stored(b), before);
  });

  test("the sales report and orders/create are the same in both shops", async () => {
    for (const d of ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12", "13"]) {
      const range = { from: `2026-10-${d}`, to: `2026-10-${d}`, interval: "total", timezone: "UTC" } as const;
      assert.deepEqual((await salesOverTime(b.db, b.orgId, range)).totals, (await salesOverTime(a.db, a.orgId, range)).totals, `2026-10-${d}`);
    }
    const shape = (p: Awaited<ReturnType<typeof orderCreated>>) => ({ taxesIncluded: p.taxes_included, lines: p.line_items.map((l) => [l.quantity, l.price, l.total_discount, l.gift_card]),
      freight: (p.shipping_lines as Row[]).map((l) => l.price), subtotal: p.subtotal_price, tax: p.total_tax, total: p.total_price, current: p.current_total_price });
    for (const n of ["#3301", "#3302", "#3303", "#3304", "#3305", "#3306", "#3307", "#3308"]) assert.deepEqual(shape(await orderCreated(b, n)), shape(await orderCreated(a, n)), n);
  });

  test("a freight-only and an item-only refund preview quote the same in both shops (Codex IMPREV3 #3b: 12.00 for #3308's freight)", async () => {
    const quotes = async (s: MockShop, name: string) => {
      const o = await s.one<{ id: string; line: string }>(`select o.id, (select l.id from base.cm__order_lines l where l.order_id = o.id order by l.unit_price_minor desc, l.id limit 1) line
        from base.cm__orders o where o.org_id = $1 and o.display_name = $2`, [s.orgId, name]);
      const freight = (await suggestRefund(s.db, s.orgId, o.id, { shipping: { fullRefund: true } })).suggestedRefund;
      // An item already refunded is refused; the refusal is compared too.
      const item = await suggestRefund(s.db, s.orgId, o.id, { refundLineItems: [{ lineItemId: o.line, quantity: 1, restockType: "NO_RESTOCK", locationId: null }] })
        .then((r) => [r.suggestedRefund.amountMinor, r.suggestedRefund.totalTaxMinor], (e: Error) => e.message);
      return { freight: freight.amountMinor, freightTax: freight.shipping.taxMinor, item };
    };
    assert.deepEqual((await quotes(a, "#3308")).freight, "1200");
    for (const n of ["#3303", "#3304", "#3306", "#3307", "#3308"]) assert.deepEqual(await quotes(b, n), await quotes(a, n), n);
  });

  test("orders/create shows each line's own gift card flag, not its product's: #3301's GC-25 line is no gift card, #3302's line with no product is one", async () => {
    for (const s of [a, b]) {
      assert.deepEqual((await orderCreated(s, "#3301")).line_items.map((l) => l.gift_card), [false]);
      assert.deepEqual((await orderCreated(s, "#3302")).line_items.map((l) => l.gift_card), [true]);
    }
  });

  test("every money invariant holds in both shops", async () => {
    assert.deepEqual(await violations(a), []);
    assert.deepEqual(await violations(b), []);
  });
});

describe("a partial refund or fulfilment of a line stored as two rows imports, each unit back on one stored unit", () => {
  let s: MockShop;
  const rows = (name: string) => s.t_pool_rows(`select l.quantity, l.unit_price_minor::text unit, l.tax_minor::text tax,
      coalesce((select sum(rl.quantity)::int from base.cm__refund_lines rl where rl.order_line_id = l.id), 0) refunded,
      coalesce((select sum(rl.amount_minor)::text from base.cm__refund_lines rl where rl.order_line_id = l.id), '0') amount,
      coalesce((select sum(rl.tax_minor)::text from base.cm__refund_lines rl where rl.order_line_id = l.id), '0') "refundTax",
      coalesce((select sum(fl.quantity)::int from base.cm__fulfillment_lines fl where fl.order_line_id = l.id), 0) shipped
    from base.cm__order_lines l join base.cm__orders o on o.id = l.order_id where l.org_id = $1 and o.display_name = $2 order by l.unit_price_minor desc, l.id`, [s.orgId, name]);
  const refund = (id: number, at: string, total: string, lines: Row[], shipping: Row[] = []) => ({ id: `gid://shopify/Refund/${id}`, createdAt: at, totalRefundedSet: money(total),
    refundLineItems: { nodes: lines }, ...(shipping.length ? { refundShippingLines: { nodes: shipping } } : {}) });
  before(async () => {
    s = await mockShop("inf");
    await importBulk(s, [
      // 9 x 9.99 with 6.43 VAT inside (rows 5 @ 9.28 and 4 @ 9.27), two refunds of 4 units each stating 2.85 VAT. The second
      // refund's tax asks for 6 units of the 9.28 row, which has 5 (the cap), and its money must not push that row past its worth.
      order(3406, { displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("89.91"), totalTaxSet: money("6.43"), transactions: [sale(93406, "89.91")],
        refunds: [93461, 93462].map((id, k) => refund(id, `2026-10-0${2 + k}T10:00:00Z`, "39.96", [refundLine(95406, 4, "39.96", "2.85")])) }),
      line(95406, 3406, "Cup", 9, "9.99", { taxLines: tax("6.43") }),
      // 3 x 10.00 (5.00 VAT inside) beside a 10.00 item (1.67 VAT): two units back with 3.34 VAT, then one with 1.67 (Shopify rounding each refund
      // apart). The last unit's tax asks for none of the 8.34 row, but the 8.33 row has no unit left (the lower bound).
      order(3407, { displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("40.00"), totalTaxSet: money("6.67"), transactions: [sale(93407, "40.00")],
        refunds: [refund(93471, "2026-10-02T10:00:00Z", "20.00", [refundLine(95407, 2, "20.00", "3.34")]), refund(93472, "2026-10-03T10:00:00Z", "10.00", [refundLine(95407, 1, "10.00", "1.67")])] }),
      line(95407, 3407, "Mug", 3, "10.00", { taxLines: tax("5.00") }),
      line(95417, 3407, "Plate", 1, "10.00", { taxLines: tax("1.67") }),
      // Input: 3 x 10.00 with 5.00 VAT inside (rows 1 @ 8.34 and 2 @ 8.33), one unit back for 10.00 with 1.67 tax.
      order(3401, { displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("30.00"), totalTaxSet: money("5.00"), transactions: [sale(93401, "30.00")],
        refunds: [refund(93411, "2026-10-02T10:00:00Z", "10.00", [refundLine(95401, 1, "10.00", "1.67")])] }),
      line(95401, 3401, "Mug", 3, "10.00", { taxLines: tax("5.00") }),
      // 2 x 9.99 with 3.33 VAT inside (rows 1 @ 8.33 and 1 @ 8.32), one unit back, and one unit shipped.
      order(3402, { displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("19.98"), totalTaxSet: money("3.33"), transactions: [sale(93402, "19.98")],
        fulfillments: [{ id: "gid://shopify/Fulfillment/96402", status: "SUCCESS", fulfillmentLineItems: { nodes: [{ lineItem: { id: "gid://shopify/LineItem/95402" }, quantity: 1 }] } }],
        refunds: [refund(93412, "2026-10-02T10:00:00Z", "9.99", [refundLine(95402, 1, "9.99", "1.67")])] }),
      line(95402, 3402, "Cup", 2, "9.99", { taxLines: tax("3.33") }),
      // 100 x 0.03 with 0.50 VAT inside, one unit back.
      order(3403, { displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("3.00"), totalTaxSet: money("0.50"), transactions: [sale(93403, "3.00")],
        refunds: [refund(93413, "2026-10-02T10:00:00Z", "0.03", [refundLine(95403, 1, "0.03", "0.01")])] }),
      line(95403, 3403, "Sticker", 100, "0.03", { taxLines: tax("0.50") }),
      // 3 x 10.00 refunded one unit at a time (1.67, 1.67 and 1.66 tax).
      order(3404, { displayFinancialStatus: "REFUNDED", taxesIncluded: true, totalPriceSet: money("30.00"), totalTaxSet: money("5.00"), transactions: [sale(93404, "30.00")],
        refunds: [["93421", "1.67"], ["93422", "1.67"], ["93423", "1.66"]].map(([id, t], k) =>
          refund(Number(id), `2026-10-0${2 + k}T10:00:00Z`, "10.00", [refundLine(95404, 1, "10.00", t)])) }),
      line(95404, 3404, "Mug", 3, "10.00", { taxLines: tax("5.00") }),
      // 3 x 10.00 and 6.00 freight with 1.00 VAT inside: one unit and the freight back.
      order(3405, { displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("36.00"), totalShippingPriceSet: money("6.00"), totalTaxSet: money("6.00"),
        transactions: [sale(93405, "36.00")],
        shippingLines: { nodes: [{ title: "Freight", originalPriceSet: money("6.00"), discountedPriceSet: money("6.00"), taxLines: tax("1.00") }] },
        refunds: [refund(93415, "2026-10-02T10:00:00Z", "16.00", [refundLine(95405, 1, "10.00", "1.67")], [refundShipping("6.00", "1.00")])] }),
      line(95405, 3405, "Mug", 3, "10.00", { taxLines: tax("5.00") }),
    ]);
  });
  after(async () => { await s.dropAll(); });

  test("one unit back is one stored unit: 8.33 and its 1.67 tax on the 8.33 row", async () => {
    assert.deepEqual(await rows("#3401"), [{ quantity: 1, unit: "834", tax: "166", refunded: 0, amount: "0", refundTax: "0", shipped: 0 },
      { quantity: 2, unit: "833", tax: "334", refunded: 1, amount: "833", refundTax: "167", shipped: 0 }]);
    assert.deepEqual(await rows("#3405"), [{ quantity: 1, unit: "834", tax: "166", refunded: 0, amount: "0", refundTax: "0", shipped: 0 },
      { quantity: 2, unit: "833", tax: "334", refunded: 1, amount: "833", refundTax: "167", shipped: 0 }]);
  });

  test("a refund and a fulfilment of one unit of a two-unit line write one row each, never a row of no units", async () => {
    const got = await rows("#3402");
    assert.deepEqual(got.reduce((n, r) => n + Number(r.refunded), 0), 1);
    assert.deepEqual(got.reduce((n, r) => n + Number(r.amount) + Number(r.refundTax), 0), 999);
    assert.deepEqual(got.reduce((n, r) => n + Number(r.shipped), 0), 1);
    const zero = await s.t_pool_rows("select count(*)::int n from base.cm__refund_lines where org_id = $1 and quantity <= 0 union all select count(*)::int from base.cm__fulfillment_lines where org_id = $1 and quantity <= 0", [s.orgId]);
    assert.deepEqual(zero, [{ n: 0 }, { n: 0 }]);
  });

  test("100 x 0.03 with one unit back, and 3 x 10.00 refunded unit by unit, end with every row within its worth and tax", async () => {
    const sticker = await rows("#3403");
    assert.deepEqual([sticker.reduce((n, r) => n + Number(r.refunded), 0), sticker.reduce((n, r) => n + Number(r.amount) + Number(r.refundTax), 0)], [1, 3]);
    assert.deepEqual(await rows("#3404"), [{ quantity: 1, unit: "834", tax: "166", refunded: 1, amount: "834", refundTax: "166", shipped: 0 },
      { quantity: 2, unit: "833", tax: "334", refunded: 2, amount: "1666", refundTax: "334", shipped: 0 }]);
  });

  test("no row is refunded more units or more than its worth when a refund's tax asks for more units of a row than it has", async () => {
    for (const name of ["#3406", "#3407"]) {
      const got = await rows(name);
      for (const r of got) {
        assert.ok(Number(r.refunded) <= Number(r.quantity), `${name}: ${JSON.stringify(r)}`);
        assert.ok(Number(r.amount) <= Number(r.unit) * Number(r.quantity), `${name}: ${JSON.stringify(r)}`);
      }
      assert.equal(got.reduce((n, r) => n + Number(r.refunded), 0), name === "#3406" ? 8 : 3);
    }
  });

  test("every money invariant holds", async () => {
    assert.deepEqual(await violations(s), []);
  });
});

describe("property: random tax-included orders with partial refunds and fulfilments import, and each refund keeps Shopify's money", () => {
  // A seeded generator, so a failure names an order that can be replayed: IMPORT_PROPERTY_SEED and IMPORT_PROPERTY_ORDERS change the run.
  const seed = Number(process.env.IMPORT_PROPERTY_SEED ?? 20261212);
  const count = Number(process.env.IMPORT_PROPERTY_ORDERS ?? 200);
  let s: MockShop;
  type Want = { refund: string; total: bigint; lines: bigint; byLine: Map<string, { units: number; subtotal: bigint; tax: bigint }>; fee: boolean };
  const wants: Want[] = [];
  /** Each line's units and money that no refund gave back, as Shopify would quote them (title "Item <id>"). */
  const remaining = new Map<string, { order: string; units: number; money: bigint }>();
  /** Units Shopify shipped of each line (title "Item <id>"). */
  const shippedBy = new Map<string, number>();
  /** Each order's fulfilment status as Shopify states it, whether or not its file says it. */
  const statusOf = new Map<string, string>();
  /** The orders whose freight a refund gave back, and the pairs of orders whose refunds name the same entries in either order. */
  const freightBack: string[] = [];
  const twins: [string, string][] = [];
  before(async () => {
    let a = seed >>> 0;
    const rnd = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const int = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));
    const pick = <T,>(xs: T[]) => xs[int(0, xs.length - 1)];
    const cents = (n: bigint) => `${n / 100n}.${(n % 100n).toString().padStart(2, "0")}`;
    const share = (x: bigint, k: bigint, q: bigint) => (x * k * 2n + q) / (2n * q); // rounded half up
    const out: Row[] = [];
    for (let k = 0; k < count; k++) {
      const id = 40000 + k;
      const rate = BigInt(pick([2000, 1000, 1300, 500, 2100]));
      const inside = (x: bigint) => (x * rate * 2n + 10000n + rate) / (2n * (10000n + rate));
      const lines = Array.from({ length: int(1, 2) }, (_, j) => {
        const q = BigInt(int(1, 12));
        const price = BigInt(pick([3, 7, 99, 999, 1000, int(1, 5000)]));
        const discount = rnd() < 0.3 ? BigInt(int(0, Number(price * q / 4n))) : 0n;
        const after = price * q - discount;
        return { lineId: 400000 + k * 10 + j, q, price, discount, after, tax: inside(after), refunded: 0n };
      });
      const shipping = rnd() < 0.4 ? BigInt(int(100, 1500)) : 0n;
      const shippingTax = shipping ? inside(shipping) : 0n;
      const total = lines.reduce((n, l) => n + l.after, 0n) + shipping;
      const orderTax = lines.reduce((n, l) => n + l.tax, 0n) + shippingTax;
      // Three kinds of order: refunds that restock nothing; refunds that cancel units never shipped (Codex IMPREV4 #4); and refunds that cancel
      // unshipped units and return shipped ones of one line in one refund, imported twice with the entries in either order (Codex IMPREV5 #3).
      const mode = pick(["none", "cancel", "mixed"] as const);
      const shippedFirst = lines.map((l) => mode === "mixed" ? BigInt(int(0, Number(l.q))) : 0n);
      const cancelled = lines.map(() => 0n);
      const returned = lines.map(() => 0n);
      type Entry = { j: number; u: bigint; sub: bigint; t: bigint; type?: "CANCEL" | "RETURN" };
      const plan: { r: number; entries: Entry[]; freight: boolean; stated: bigint; cash: bigint; merchandise: bigint }[] = [];
      const take = (j: number, u: bigint, type?: Entry["type"]): Entry => {
        const l = lines[j];
        const sub = share(l.after, l.refunded + u, l.q) - share(l.after, l.refunded, l.q);
        const t = share(l.tax, l.refunded + u, l.q) - share(l.tax, l.refunded, l.q);
        l.refunded += u;
        return { j, u, sub, t, type };
      };
      for (let r = 0, n = int(1, 3); r < n; r++) {
        const entries: Entry[] = [];
        lines.forEach((l, j) => {
          if (mode === "mixed") {
            const c = BigInt(int(0, Number(l.q - shippedFirst[j] - cancelled[j])));
            const back = BigInt(int(0, Number(shippedFirst[j] - returned[j])));
            cancelled[j] += c;
            returned[j] += back;
            const pair = [...(c ? [take(j, c, "CANCEL")] : []), ...(back ? [take(j, back, "RETURN")] : [])];
            entries.push(...pair);
            return;
          }
          const u = BigInt(int(0, Number(l.q - l.refunded)));
          if (!u) return;
          if (mode === "cancel") cancelled[j] += u;
          entries.push(take(j, u, mode === "cancel" ? "CANCEL" : undefined));
        });
        const freight = shipping > 0n && r === n - 1 && rnd() < 0.5;
        if (!entries.length && !freight) continue;
        const merchandise = entries.reduce((m, e) => m + e.sub, 0n);
        const stated = merchandise + (freight ? shipping : 0n);
        // A third of the refunds keep a fee (a restocking or label fee): they pay less than the lines and freight they give back (Codex IMPREV5 #1).
        const cash = stated >= 2n && rnd() < 0.3 ? stated - BigInt(int(1, Number(stated - 1n))) : stated;
        plan.push({ r, entries, freight, stated, cash, merchandise });
      }
      const shippedNow = lines.map((l, j) => mode === "mixed" ? shippedFirst[j] : rnd() < 0.5 ? BigInt(int(0, Number(mode === "cancel" ? l.q - l.refunded : l.q))) : 0n);
      // Shopify's fulfilment status counts the units left after cancellations; half the files leave it out (Codex IMPREV5 #4).
      const toShip = lines.reduce((n, l, j) => n + l.q - cancelled[j], 0n);
      const shippedUnits = shippedNow.reduce((n, u) => n + u, 0n);
      const fulfillmentStatus = shippedUnits === 0n ? "UNFULFILLED" : shippedUnits >= toShip ? "FULFILLED" : "PARTIALLY_FULFILLED";
      const stateStatus = rnd() < 0.5;
      const refundedTotal = plan.reduce((n, p) => n + p.cash, 0n);
      const emit = (oid: number, lid: (j: number) => number, rid: (r: number) => number, reverse: boolean) => {
        const refunds = plan.map((p) => {
          const entries = reverse ? [...p.entries].reverse() : p.entries;
          const byLine = new Map<string, { units: number; subtotal: bigint; tax: bigint }>();
          for (const e of p.entries) {
            const g = byLine.get(`Item ${lid(e.j)}`) ?? { units: 0, subtotal: 0n, tax: 0n };
            byLine.set(`Item ${lid(e.j)}`, { units: g.units + Number(e.u), subtotal: g.subtotal + e.sub, tax: g.tax + e.t });
          }
          wants.push({ refund: `shopify:refund:${rid(p.r)}`, total: p.cash, lines: p.merchandise, byLine, fee: p.cash < p.stated });
          return { id: `gid://shopify/Refund/${rid(p.r)}`, createdAt: `2026-10-${String(2 + p.r).padStart(2, "0")}T10:00:00Z`, totalRefundedSet: money(cents(p.cash)),
            refundLineItems: { nodes: entries.map((e) => ({ ...refundLine(lid(e.j), Number(e.u), cents(e.sub), cents(e.t)), ...(e.type ? { restockType: e.type } : {}) })) },
            ...(p.freight ? { refundShippingLines: { nodes: [refundShipping(cents(shipping), cents(shippingTax))] } } : {}) };
        });
        const shipped = lines.flatMap((l, j) => shippedNow[j] ? [{ lineItem: { id: `gid://shopify/LineItem/${lid(j)}` }, quantity: Number(shippedNow[j]) }] : []);
        lines.forEach((_, j) => { if (shippedNow[j]) shippedBy.set(`Item ${lid(j)}`, Number(shippedNow[j])); });
        statusOf.set(`#${oid}`, { FULFILLED: "fulfilled", PARTIALLY_FULFILLED: "partial", UNFULFILLED: "unfulfilled" }[fulfillmentStatus]);
        if (plan.some((p) => p.freight)) freightBack.push(`#${oid}`);
        out.push(order(oid, { ...(stateStatus ? { displayFulfillmentStatus: fulfillmentStatus } : {}),
          displayFinancialStatus: refundedTotal === total ? "REFUNDED" : refunds.length ? "PARTIALLY_REFUNDED" : "PAID", taxesIncluded: true,
          totalPriceSet: money(cents(total)), totalTaxSet: money(cents(orderTax)), totalShippingPriceSet: money(cents(shipping)),
          totalDiscountsSet: money(cents(lines.reduce((n, l) => n + l.discount, 0n))), transactions: [sale(oid, cents(total))],
          ...(shipping ? { shippingLines: { nodes: [{ title: "Freight", originalPriceSet: money(cents(shipping)), discountedPriceSet: money(cents(shipping)), taxLines: tax(cents(shippingTax)) }] } } : {}),
          ...(shipped.length ? { fulfillments: [{ id: `gid://shopify/Fulfillment/${oid}`, status: "SUCCESS", fulfillmentLineItems: { nodes: shipped } }] } : {}),
          refunds }));
        lines.forEach((l, j) => remaining.set(`Item ${lid(j)}`, { order: `#${oid}`, units: Number(l.q - l.refunded), money: l.after - share(l.after, l.refunded, l.q) }));
        lines.forEach((l, j) => out.push(line(lid(j), oid, `Item ${lid(j)}`, Number(l.q), cents(l.price), { taxLines: tax(cents(l.tax)),
          ...(l.discount ? { discountAllocations: [{ allocatedAmountSet: money(cents(l.discount)) }] } : {}) })));
      };
      emit(id, (j) => lines[j].lineId, (r) => 4000000 + k * 10 + r, false);
      if (mode === "mixed" && plan.some((p) => new Set(p.entries.map((e) => e.j)).size < p.entries.length)) {
        emit(60000 + k, (j) => 600000 + k * 10 + j, (r) => 6000000 + k * 10 + r, true);
        twins.push([`#${id}`, `#${60000 + k}`]);
      }
    }
    s = await mockShop("ing");
    await importBulk(s, out);
  });
  after(async () => { await s?.dropAll(); });

  test("every refund keeps Shopify's amount, and its lines hold exactly the merchandise and tax Shopify gave back", async () => {
    const got = new Map((await s.t_pool_rows(`select f.stripe_refund_id id, f.amount_minor::text total,
        (select coalesce(sum(rl.amount_minor + rl.tax_minor), 0)::text from base.cm__refund_lines rl where rl.refund_id = f.id) lines
      from base.cm__refunds f where f.org_id = $1`, [s.orgId]) as { id: string; total: string; lines: string }[]).map((r) => [r.id, r]));
    // A refund that kept a fee paid less than its lines: they hold at most what it gave back (its stated lines are in refunds/create, below).
    const wrong = wants.filter((w) => got.get(w.refund)?.total !== w.total.toString()
      || (w.fee ? BigInt(got.get(w.refund)?.lines ?? -1) > w.lines : got.get(w.refund)?.lines !== w.lines.toString()));
    assert.deepEqual(wrong.map((w) => ({ ...w, total: w.total.toString(), lines: w.lines.toString(), got: got.get(w.refund) })), []);
  });

  test("refunds/create gives each Shopify line back exactly the units, money and tax Shopify refunded on it (Codex IMPREV3 #1b)", async () => {
    const refunds = await s.t_pool_rows(`select f.stripe_refund_id ref, f.id, o.legacy_id::text legacy from base.cm__refunds f join base.cm__orders o on o.id = f.order_id where f.org_id = $1`, [s.orgId]) as
      { ref: string; id: string; legacy: string }[];
    const wrong: Row[] = [];
    for (const r of refunds) {
      const want = wants.find((w) => w.refund === r.ref)!;
      const body = await renderPayload({ db: s.db, orgId: s.orgId, topic: "refunds/create", shopDomain: "x.myshopify.com", metafieldNamespaces: [], at: new Date() },
        { id: r.legacy, refundId: r.id }) as { refund_line_items: { quantity: number; subtotal: string; total_tax: string; line_item: { title: string } }[] };
      const got = new Map<string, { units: number; subtotal: bigint; tax: bigint }>();
      for (const l of body.refund_line_items) {
        const g = got.get(l.line_item.title) ?? { units: 0, subtotal: 0n, tax: 0n };
        got.set(l.line_item.title, { units: g.units + l.quantity, subtotal: g.subtotal + BigInt(Math.round(Number(l.subtotal) * 100)), tax: g.tax + BigInt(Math.round(Number(l.total_tax) * 100)) });
      }
      const show = (m: Map<string, { units: number; subtotal: bigint; tax: bigint }>) => JSON.stringify([...m].sort(), (_k, v: unknown) => typeof v === "bigint" ? v.toString() : v);
      if (show(got) !== show(want.byLine)) wrong.push({ refund: r.ref, want: show(want.byLine), got: show(got) });
    }
    assert.deepEqual(wrong, []);
  });

  test("a preview of each line's remaining units quotes exactly what Shopify says remains (Codex IMPREV3 #1b)", async () => {
    const rows = await s.t_pool_rows(`select o.id "order", l.id, l.product_title title,
        l.quantity - coalesce((select sum(rl.quantity) from base.cm__refund_lines rl where rl.order_line_id = l.id), 0)::int "left"
      from base.cm__order_lines l join base.cm__orders o on o.id = l.order_id where l.org_id = $1`, [s.orgId]) as { order: string; id: string; title: string; left: number }[];
    const wrong: Row[] = [];
    for (const [title, want] of remaining) {
      const mine = rows.filter((r) => r.title === title && Number(r.left) > 0);
      if (!want.units) continue;
      const quote = await suggestRefund(s.db, s.orgId, mine[0].order, { refundLineItems: mine.map((r) => ({ lineItemId: r.id, quantity: Number(r.left), restockType: "NO_RESTOCK" as const, locationId: null })) });
      if (quote.suggestedRefund.amountMinor !== want.money.toString() || mine.reduce((n, r) => n + Number(r.left), 0) !== want.units) {
        wrong.push({ order: want.order, title, units: want.units, want: want.money.toString(), got: quote.suggestedRefund.amountMinor });
      }
    }
    assert.deepEqual(wrong, []);
  });

  test("no row ships a unit its refunds cancelled, and each Shopify line's rows ship what Shopify shipped (Codex IMPREV4 #4)", async () => {
    const rows = await s.t_pool_rows(`select l.product_title title, l.quantity,
        coalesce((select sum(rl.quantity) from base.cm__refund_lines rl where rl.order_line_id = l.id and rl.restock_type = 'CANCEL'), 0)::int cancelled,
        coalesce((select sum(fl.quantity) from base.cm__fulfillment_lines fl where fl.order_line_id = l.id), 0)::int shipped
      from base.cm__order_lines l where l.org_id = $1`, [s.orgId]) as { title: string; quantity: number; cancelled: number; shipped: number }[];
    assert.deepEqual(rows.filter((r) => r.shipped + r.cancelled > r.quantity), []);
    const perLine = new Map<string, number>();
    for (const r of rows) perLine.set(r.title, (perLine.get(r.title) ?? 0) + r.shipped);
    assert.deepEqual([...perLine].filter(([title, n]) => n !== (shippedBy.get(title) ?? 0)), []);
  });

  test("a refund that kept a fee leaves none of the freight it gave back to offer again (Codex IMPREV5 #1)", async () => {
    assert.ok(freightBack.length > 0);
    const wrong: Row[] = [];
    for (const name of freightBack) {
      const { id } = await s.one<{ id: string }>("select id from base.cm__orders where org_id = $1 and display_name = $2", [s.orgId, name]);
      const r = (await suggestRefund(s.db, s.orgId, id, { refundLineItems: [], shipping: { fullRefund: true } })).suggestedRefund;
      if (r.amountMinor !== "0") wrong.push({ name, amount: r.amountMinor, freight: r.shipping.amountMinor, tax: r.totalTaxMinor });
    }
    assert.deepEqual(wrong, []);
  });

  test("a refund's entries stored in either order give the same rows (Codex IMPREV5 #3)", async () => {
    assert.ok(twins.length > 0);
    const rowsOf = async (name: string) => s.t_pool_rows(`select l.quantity, l.unit_price_minor::text price, l.tax_minor::text tax,
        coalesce((select sum(rl.quantity) from base.cm__refund_lines rl where rl.order_line_id = l.id and rl.restock_type = 'CANCEL'), 0)::int cancelled,
        coalesce((select sum(rl.quantity) from base.cm__refund_lines rl where rl.order_line_id = l.id and rl.restock_type <> 'CANCEL'), 0)::int returned,
        coalesce((select sum(rl.amount_minor) from base.cm__refund_lines rl where rl.order_line_id = l.id), 0)::text amount,
        coalesce((select sum(rl.tax_minor) from base.cm__refund_lines rl where rl.order_line_id = l.id), 0)::text "refundTax",
        coalesce((select sum(fl.quantity) from base.cm__fulfillment_lines fl where fl.order_line_id = l.id), 0)::int shipped
      from base.cm__order_lines l join base.cm__orders o on o.id = l.order_id where l.org_id = $1 and o.display_name = $2
      order by l.shopify_line_position, l.unit_price_minor desc, l.quantity`, [s.orgId, name]);
    const wrong: Row[] = [];
    for (const [a, b] of twins) {
      const [x, y] = [await rowsOf(a), await rowsOf(b)];
      if (JSON.stringify(x) !== JSON.stringify(y)) wrong.push({ a, b, x, y });
    }
    assert.deepEqual(wrong, []);
  });

  test("each order's fulfilment status is Shopify's, whether or not its file states it (Codex IMPREV5 #4)", async () => {
    const got = await s.t_pool_rows("select display_name name, fulfillment_status status from base.cm__orders where org_id = $1", [s.orgId]) as { name: string; status: string }[];
    assert.deepEqual(got.filter((o) => statusOf.get(o.name) !== o.status).map((o) => ({ ...o, want: statusOf.get(o.name) })), []);
  });

  test("no stored row is refunded or shipped more units, merchandise or tax than it holds", async () => {
    const over = await s.t_pool_rows(`select o.display_name name, l.quantity, l.unit_price_minor::text unit, l.tax_minor::text tax, r.units, r.amount::text, r.tax::text "refundTax", f.units shipped
      from base.cm__order_lines l join base.cm__orders o on o.id = l.order_id
      cross join lateral (select coalesce(sum(rl.quantity), 0)::int units, coalesce(sum(rl.amount_minor), 0) amount, coalesce(sum(rl.tax_minor), 0) tax from base.cm__refund_lines rl where rl.order_line_id = l.id) r
      cross join lateral (select coalesce(sum(fl.quantity), 0)::int units from base.cm__fulfillment_lines fl where fl.order_line_id = l.id) f
      where l.org_id = $1 and (r.units > l.quantity or f.units > l.quantity or r.amount > l.unit_price_minor * l.quantity - l.discount_minor or r.tax > l.tax_minor)`, [s.orgId]);
    assert.deepEqual(over, []);
  });

  test("every money invariant holds", async () => {
    assert.deepEqual(await violations(s), []);
  });
});

describe("Codex IMPREV3 inputs #1, #1b and #2, rebuilt from its report (round 7)", () => {
  let s: MockShop;
  const refund = (id: number, at: string, total: string, lines: Row[], shipping: Row[] = []) => ({ id: `gid://shopify/Refund/${id}`, createdAt: at, totalRefundedSet: money(total),
    refundLineItems: { nodes: lines }, ...(shipping.length ? { refundShippingLines: { nodes: shipping } } : {}) });
  const freight = (price: string, vat: string) => ({ title: "Freight", originalPriceSet: money(price), discountedPriceSet: money(price), taxLines: tax(vat) });
  const orderOf = (name: string) => s.one<{ id: string; legacy: string }>("select id, legacy_id::text legacy from base.cm__orders where org_id = $1 and display_name = $2", [s.orgId, name]);
  /** The order's lines with what is left of each, as a refund preview reads them. */
  const linesLeft = (name: string) => s.t_pool_rows(`select l.id, l.quantity - coalesce((select sum(rl.quantity) from base.cm__refund_lines rl where rl.order_line_id = l.id), 0) as "left"
    from base.cm__order_lines l join base.cm__orders o on o.id = l.order_id where l.org_id = $1 and o.display_name = $2 order by l.unit_price_minor desc, l.id`, [s.orgId, name]) as Promise<{ id: string; left: number }[]>;
  const preview = async (name: string, lines: { id: string; quantity: number }[]) => (await suggestRefund(s.db, s.orgId, (await orderOf(name)).id,
    { refundLineItems: lines.map((l) => ({ lineItemId: l.id, quantity: l.quantity, restockType: "NO_RESTOCK" as const, locationId: null })) })).suggestedRefund;
  before(async () => {
    s = await mockShop("inh");
    await importBulk(s, [
      // #1: three units at 9.99, 29.97 with 5.00 VAT inside; one back for 9.99 with 1.67 VAT.
      order(3501, { displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("29.97"), totalTaxSet: money("5.00"), transactions: [sale(93501, "29.97")],
        refunds: [refund(93511, "2026-10-02T10:00:00Z", "9.99", [refundLine(95501, 1, "9.99", "1.67")])] }),
      line(95501, 3501, "Cap", 3, "9.99", { taxLines: tax("5.00") }),
      // #1b: three shirts at 20.00 with 2.86 VAT inside; two back for 40.00 with 1.90 VAT.
      order(3502, { displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("60.00"), totalTaxSet: money("2.86"), transactions: [sale(93502, "60.00")],
        refunds: [refund(93512, "2026-10-02T10:00:00Z", "40.00", [refundLine(95502, 2, "40.00", "1.90")])] }),
      line(95502, 3502, "Shirt", 3, "20.00", { taxLines: tax("2.86") }),
      // #1b: three at 9.99 with a 0.01 discount (29.96, 5.00 VAT inside); two back for 19.97 with 3.33 VAT. 9.99 remains.
      order(3503, { displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("29.96"), totalTaxSet: money("5.00"), totalDiscountsSet: money("0.01"),
        transactions: [sale(93503, "29.96")], refunds: [refund(93513, "2026-10-02T10:00:00Z", "19.97", [refundLine(95503, 2, "19.97", "3.33")])] }),
      line(95503, 3503, "Cap", 3, "9.99", { taxLines: tax("5.00"), discountAllocations: [{ allocatedAmountSet: money("0.01") }] }),
      // #2: two tax-free units at 100.00 and two freight lines of 5.00 + 1.00 VAT; the first freight line refunded for 6.00. Tax on top...
      order(3504, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("212.00"), totalShippingPriceSet: money("10.00"), totalTaxSet: money("2.00"),
        transactions: [sale(93504, "212.00")], shippingLines: { nodes: [freight("5.00", "1.00"), freight("5.00", "1.00")] },
        refunds: [refund(93514, "2026-10-02T10:00:00Z", "6.00", [], [refundShipping("5.00", "1.00")])] }),
      line(95504, 3504, "Oak Stool", 2, "100.00"),
      // ...and with the VAT inside the 6.00 freight lines.
      order(3505, { displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("212.00"), totalShippingPriceSet: money("12.00"), totalTaxSet: money("2.00"),
        transactions: [sale(93505, "212.00")], shippingLines: { nodes: [freight("6.00", "1.00"), freight("6.00", "1.00")] },
        refunds: [refund(93515, "2026-10-02T10:00:00Z", "6.00", [], [refundShipping("6.00", "1.00")])] }),
      line(95505, 3505, "Oak Stool", 2, "100.00"),
    ]);
  });
  after(async () => { await s.dropAll(); });

  test("#1: the order imports, one unit back", async () => {
    const left = await linesLeft("#3501");
    assert.equal(left.reduce((n, l) => n + Number(l.left), 0), 2);
  });

  test("#1b: refunds/create shows the two shirts back at 20.00 each (40.00, 1.90 tax)", async () => {
    const o = await orderOf("#3502");
    const { id } = await s.one<{ id: string }>("select id from base.cm__refunds where order_id = $1", [o.id]);
    const body = await renderPayload({ db: s.db, orgId: s.orgId, topic: "refunds/create", shopDomain: "x.myshopify.com", metafieldNamespaces: [], at: new Date() },
      { id: o.legacy, refundId: id }) as { refund_line_items: { quantity: number; subtotal: string; total_tax: string }[] };
    console.error("REFUND-1B", JSON.stringify(body.refund_line_items.map((l) => [l.quantity, l.subtotal, l.total_tax])));
    const perUnit = body.refund_line_items.map((l) => Math.round(Number(l.subtotal) * 100) / l.quantity);
    assert.deepEqual({ units: body.refund_line_items.reduce((n, l) => n + l.quantity, 0), perUnit: [...new Set(perUnit)] }, { units: 2, perUnit: [2000] });
    assert.equal(body.refund_line_items.reduce((n, l) => n + Math.round(Number(l.total_tax) * 100), 0), 190);
  });

  test("#1b: after 19.97 back on 3 x 9.99 less 0.01, the last unit previews at 9.99", async () => {
    const left = (await linesLeft("#3503")).filter((l) => Number(l.left) > 0);
    assert.deepEqual(left.map((l) => Number(l.left)), [1]);
    assert.equal((await preview("#3503", [{ id: left[0].id, quantity: 1 }])).amountMinor, "999");
  });

  for (const name of ["#3504", "#3505"]) {
    test(`#2 ${name}: after the first taxed freight line is refunded, one tax-free item previews at 100.00, both at 200.00`, async () => {
      const [l] = await linesLeft(name);
      const one = await preview(name, [{ id: l.id, quantity: 1 }]);
      const two = await preview(name, [{ id: l.id, quantity: 2 }]);
      assert.deepEqual({ one: one.amountMinor, oneTax: one.totalTaxMinor, two: two.amountMinor }, { one: "10000", oneTax: "0", two: "20000" });
    });
  }

  test("every money invariant holds", async () => {
    assert.deepEqual(await violations(s), []);
  });
});

describe("a refund that paid less than its lines state leaves the units left quoted at their own value", () => {
  let s: MockShop;
  const refund = (id: number, total: string, lines: Row[]) => ({ id: `gid://shopify/Refund/${id}`, createdAt: "2026-10-02T10:00:00Z", totalRefundedSet: money(total),
    refundLineItems: { nodes: lines } });
  /** A preview of `quantity` of the order's (one) line: its amount and tax. */
  const quote = async (name: string, quantity: number) => {
    const o = await s.one<{ id: string; line: string }>(`select o.id, (select l.id from base.cm__order_lines l where l.order_id = o.id limit 1) line
      from base.cm__orders o where o.org_id = $1 and o.display_name = $2`, [s.orgId, name]);
    const r = (await suggestRefund(s.db, s.orgId, o.id, { refundLineItems: [{ lineItemId: o.line, quantity, restockType: "NO_RESTOCK", locationId: null }] })).suggestedRefund;
    return { amount: r.amountMinor, tax: r.totalTaxMinor };
  };
  before(async () => {
    s = await mockShop("inr");
    await importBulk(s, [
      // 1: 2 x 50.00, no tax; one unit back stating 50.00, 40.00 paid (a 10.00 fee kept).
      order(3701, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("100.00"), transactions: [sale(93701, "100.00")],
        refunds: [refund(93711, "40.00", [refundLine(95701, 1, "50.00", "0.00")])] }),
      line(95701, 3701, "Lamp", 2, "50.00"),
      // 2: 3 x 10.00 and 3.00 tax on top; two units back stating 20.00 + 2.00, 12.00 paid.
      order(3702, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("33.00"), totalTaxSet: money("3.00"), transactions: [sale(93702, "33.00")],
        refunds: [refund(93712, "12.00", [refundLine(95702, 2, "20.00", "2.00")])] }),
      line(95702, 3702, "Mug", 3, "10.00", { taxLines: tax("3.00") }),
      // 3: tax inside, 3 x 12.00 with 6.00 inside; two units back stating 24.00 (4.00 tax), 14.00 paid.
      order(3703, { displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("36.00"), totalTaxSet: money("6.00"), transactions: [sale(93703, "36.00")],
        refunds: [refund(93713, "14.00", [refundLine(95703, 2, "24.00", "4.00")])] }),
      line(95703, 3703, "Bowl", 3, "12.00", { taxLines: tax("6.00") }),
      // 4: 4 x 25.00; one unit back stating 25.00, 20.00 paid.
      order(3704, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("100.00"), transactions: [sale(93704, "100.00")],
        refunds: [refund(93714, "20.00", [refundLine(95704, 1, "25.00", "0.00")])] }),
      line(95704, 3704, "Vase", 4, "25.00"),
      // 5 (control): 3 x 10.00 and 3.00 tax on top; two units back paid in full, 22.00.
      order(3705, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("33.00"), totalTaxSet: money("3.00"), transactions: [sale(93705, "33.00")],
        refunds: [refund(93715, "22.00", [refundLine(95705, 2, "20.00", "2.00")])] }),
      line(95705, 3705, "Mug", 3, "10.00", { taxLines: tax("3.00") }),
    ]);
  });
  after(async () => { await s.dropAll(); });

  test("1: 2 x 50.00, one back for 40.00 of a stated 50.00: the last unit quotes 50.00", async () => {
    assert.deepEqual(await quote("#3701", 1), { amount: "5000", tax: "0" });
  });
  test("2: 3 x 10.00 + tax on top, 12.00 paid of a stated 22.00: the last unit quotes 10.00 + 1.00", async () => {
    assert.deepEqual(await quote("#3702", 1), { amount: "1100", tax: "100" });
  });
  test("3: 3 x 12.00 with tax inside, 14.00 paid of a stated 24.00: the last unit quotes 12.00", async () => {
    assert.deepEqual((await quote("#3703", 1)).amount, "1200");
  });
  test("4: 4 x 25.00, 20.00 paid of a stated 25.00: one unit quotes 25.00, three 75.00", async () => {
    assert.deepEqual([(await quote("#3704", 1)).amount, (await quote("#3704", 3)).amount], ["2500", "7500"]);
  });
  test("5 (control): 3 x 10.00 + tax on top, two units paid in full: the last unit quotes 10.00 + 1.00", async () => {
    assert.deepEqual(await quote("#3705", 1), { amount: "1100", tax: "100" });
  });
  test("every money invariant holds", async () => {
    assert.deepEqual(await violations(s), []);
  });
});

describe("Codex IMPREV4 #1, #3 and #4, rebuilt from its report (round 8)", () => {
  let s: MockShop;
  const refund = (id: number, at: string, total: string, lines: Row[]) => ({ id: `gid://shopify/Refund/${id}`, createdAt: at, totalRefundedSet: money(total), refundLineItems: { nodes: lines } });
  const quote = async (name: string, title: string, quantity: number) => {
    const o = await s.one<{ id: string; line: string }>(`select o.id, (select l.id from base.cm__order_lines l where l.order_id = o.id and l.product_title = $3 order by l.id limit 1) line
      from base.cm__orders o where o.org_id = $1 and o.display_name = $2`, [s.orgId, name, title]);
    const r = (await suggestRefund(s.db, s.orgId, o.id, { refundLineItems: [{ lineItemId: o.line, quantity, restockType: "NO_RESTOCK", locationId: null }] })).suggestedRefund;
    return { amount: r.amountMinor, tax: r.totalTaxMinor };
  };
  before(async () => {
    s = await mockShop("ins");
    await importBulk(s, [
      // #1: 2 x 20.00; one returned, merchandise 20.00, 15.00 paid back (a restocking fee).
      order(3801, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("40.00"), transactions: [sale(93801, "40.00")],
        refunds: [refund(93811, "2026-10-02T10:00:00Z", "15.00", [refundLine(95801, 1, "20.00", "0.00")])] }),
      line(95801, 3801, "Lamp", 2, "20.00"),
      // #3: 2 x 0.99 with 0.15 tax on top and an untaxed 3.00 product; the first taxable unit back for 1.06 (0.07 tax).
      order(3802, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("5.13"), totalTaxSet: money("0.15"), transactions: [sale(93802, "5.13")],
        refunds: [refund(93812, "2026-10-02T10:00:00Z", "1.06", [refundLine(95802, 1, "0.99", "0.07")])] }),
      line(95802, 3802, "Pin", 2, "0.99", { taxLines: tax("0.15") }),
      line(95812, 3802, "Book", 1, "3.00"),
      // #3, second input: both taxable units back, 1.06 each.
      order(3803, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("5.13"), totalTaxSet: money("0.15"), transactions: [sale(93803, "5.13")],
        refunds: [refund(93813, "2026-10-02T10:00:00Z", "1.06", [refundLine(95803, 1, "0.99", "0.07")]), refund(93823, "2026-10-03T10:00:00Z", "1.06", [refundLine(95803, 1, "0.99", "0.07")])] }),
      line(95803, 3803, "Pin", 2, "0.99", { taxLines: tax("0.15") }),
      line(95813, 3803, "Book", 1, "3.00"),
      // #4: 3 x 9.99 with 5.00 tax inside; one cancelled for 9.99 (1.67 tax), the other two shipped.
      order(3804, { displayFinancialStatus: "PARTIALLY_REFUNDED", displayFulfillmentStatus: "FULFILLED", taxesIncluded: true, totalPriceSet: money("29.97"), totalTaxSet: money("5.00"),
        transactions: [sale(93804, "29.97")],
        fulfillments: [{ id: "gid://shopify/Fulfillment/96804", status: "SUCCESS", fulfillmentLineItems: { nodes: [{ lineItem: { id: "gid://shopify/LineItem/95804" }, quantity: 2 }] } }],
        refunds: [refund(93814, "2026-10-02T10:00:00Z", "9.99", [{ ...refundLine(95804, 1, "9.99", "1.67"), restockType: "CANCEL" }])] }),
      line(95804, 3804, "Cap", 3, "9.99", { taxLines: tax("5.00") }),
    ]);
  });
  after(async () => { await s.dropAll(); });

  test("#1: after one 20.00 unit came back for 15.00 (a fee kept), the other quotes 20.00", async () => {
    assert.deepEqual(await quote("#3801", "Lamp", 1), { amount: "2000", tax: "0" });
  });
  test("#3: after one 0.99 unit came back with 0.07 tax, the last quotes 1.07 (0.08 tax left)", async () => {
    assert.deepEqual(await quote("#3802", "Pin", 1), { amount: "107", tax: "8" });
  });
  test("#3: after both 0.99 units came back with 0.07 tax each, the untaxed 3.00 product quotes 3.00", async () => {
    assert.deepEqual(await quote("#3803", "Book", 1), { amount: "300", tax: "0" });
  });
  test("#4: no row ships a unit its refund cancelled: two shipped, one cancelled, none fulfillable", async () => {
    const rows = await s.t_pool_rows(`select l.quantity,
        coalesce((select sum(rl.quantity) from base.cm__refund_lines rl where rl.order_line_id = l.id and rl.restock_type = 'CANCEL'), 0)::int cancelled,
        coalesce((select sum(fl.quantity) from base.cm__fulfillment_lines fl where fl.order_line_id = l.id), 0)::int shipped
      from base.cm__order_lines l join base.cm__orders o on o.id = l.order_id where l.org_id = $1 and o.display_name = '#3804'`, [s.orgId]) as { quantity: number; cancelled: number; shipped: number }[];
    for (const r of rows) assert.ok(r.shipped + r.cancelled <= r.quantity, JSON.stringify(rows));
    assert.deepEqual([rows.reduce((n, r) => n + r.shipped, 0), rows.reduce((n, r) => n + r.cancelled, 0)], [2, 1]);
    const body = await orderCreated(s, "#3804");
    assert.equal(body.line_items.reduce((n, l) => n + Number(l.fulfillable_quantity), 0), 0);
  });
  test("every money invariant holds", async () => {
    assert.deepEqual(await violations(s), []);
  });
});

describe("a plain order CSV whose tax convention the importer inferred keeps each line's own tax through orders/export.csv (Codex IMPREV4 #2)", () => {
  let a: MockShop;
  let b: MockShop;
  // Two 100.00 items, a mug with 10.00 tax and a tax-free book, 215.00 paid with a 5.00 tip; no history and no tax-inclusion flag.
  const plain = [
    "Name,Email,Financial Status,Currency,Created at,Lineitem quantity,Lineitem name,Lineitem price,Total,Taxes,Tax 1 Name,Tax 1 Value",
    "#3901,buyer3901@example.com,paid,CUR,2026-10-01 10:00:00 +0000,1,Mug,100.00,215.00,10.00,GST,10.00",
    "#3901,,,,,1,Book,100.00,,,,",
    // Codex's second witness: a 120.00 item with 20.00 tax and a 125.00 total (a 5.00 tip), no flag. Its quote is the same in both shops.
    "#3902,buyer3902@example.com,paid,CUR,2026-10-02 10:00:00 +0000,1,Throw,120.00,125.00,20.00,VAT,20.00",
  ].join("\n");
  const importCsv = async (s: MockShop, text: string) => {
    const { drafts } = readInputs({ orders: ["orders.csv"] }, await currencyOf(s), () => text);
    assert.deepEqual(drafts.errors, []);
    const report = await runImport(drafts, { api: appApi(s.app, s.orgId, s.token), dryRun: false, by: "test", record: false });
    assert.equal(report.errors.length, 0, JSON.stringify(report.errors));
  };
  const quotes = async (s: MockShop, name = "#3901") => {
    const o = await s.one<{ id: string }>("select id from base.cm__orders where org_id = $1 and display_name = $2", [s.orgId, name]);
    const lines = await s.t_pool_rows("select id, product_title title, tax_minor::text tax from base.cm__order_lines where order_id = $1 order by product_title", [o.id]) as { id: string; title: string; tax: string }[];
    const out: Row = {};
    for (const l of lines) {
      const r = (await suggestRefund(s.db, s.orgId, o.id, { refundLineItems: [{ lineItemId: l.id, quantity: 1, restockType: "NO_RESTOCK", locationId: null }] })).suggestedRefund;
      out[l.title] = { tax: l.tax, quote: r.amountMinor };
    }
    return out;
  };
  before(async () => {
    a = await mockShop("int");
    b = await mockShop("inu");
    await importCsv(a, plain.replaceAll("CUR", await currencyOf(a)));
    const res = await a.app.request(`/admin/v1/orgs/${a.orgId}/orders/export.csv`, { headers: { authorization: `Bearer ${a.token}` } });
    assert.equal(res.status, 200);
    await importCsv(b, await res.text());
  });
  after(async () => { await a.dropAll(); await b.dropAll(); });

  test("shop A quotes the mug at 110.00 and the book at 100.00, and shop B the same, with the same line tax", async () => {
    assert.deepEqual(await quotes(a), { Book: { tax: "0", quote: "10000" }, Mug: { tax: "1000", quote: "11000" } });
    assert.deepEqual(await quotes(b), await quotes(a));
    assert.deepEqual(await quotes(b, "#3902"), await quotes(a, "#3902"));
  });
  test("every money invariant holds in both shops", async () => {
    assert.deepEqual(await violations(a), []);
    assert.deepEqual(await violations(b), []);
  });
});

describe("Codex IMPREV5, rebuilt from its report (round 9)", () => {
  let s: MockShop;
  let b: MockShop;
  const refund = (id: number, total: string, fields: Row, at = "2026-10-02T10:00:00Z") => ({ id: `gid://shopify/Refund/${id}`, createdAt: at, totalRefundedSet: money(total), ...fields });
  const orderOf = (shop: MockShop, name: string) => shop.one<{ id: string; legacy: string; status: string }>(
    "select id, legacy_id::text legacy, fulfillment_status status from base.cm__orders where org_id = $1 and display_name = $2", [shop.orgId, name]);
  /** Admin's preview of one line's units (all of them unless `quantity`), or of the freight alone. */
  const quote = async (name: string, spec: { line?: string; quantity?: number; freight?: boolean }, shop = s) => {
    const o = await orderOf(shop, name);
    const rows = spec.line ? await shop.t_pool_rows("select id, quantity from base.cm__order_lines where order_id = $1 and product_title = $2 order by id", [o.id, spec.line]) as { id: string; quantity: number }[] : [];
    let want = spec.quantity ?? rows.reduce((n, r) => n + r.quantity, 0);
    const lines = rows.flatMap((r) => { const q = Math.min(want, r.quantity); want -= q; return q ? [{ lineItemId: r.id, quantity: q, restockType: "NO_RESTOCK" as const, locationId: null }] : []; });
    const r = (await suggestRefund(shop.db, shop.orgId, o.id, { refundLineItems: lines, ...(spec.freight ? { shipping: { fullRefund: true } } : {}) })).suggestedRefund;
    return { amount: r.amountMinor, tax: r.totalTaxMinor, freight: r.shipping.amountMinor };
  };
  const refundBody = async (name: string) => {
    const o = await orderOf(s, name);
    const { id } = await s.one<{ id: string }>("select id from base.cm__refunds where order_id = $1", [o.id]);
    return await renderPayload({ db: s.db, orgId: s.orgId, topic: "refunds/create", shopDomain: "x.myshopify.com", metafieldNamespaces: [], at: new Date() }, { id: o.legacy, refundId: id }) as
      { refund_line_items: { quantity: number; subtotal: number; total_tax: number }[]; order_adjustments: { kind: string; amount: string; tax_amount: string }[] };
  };
  /** Each stored row of an order: units, price, and what its refunds cancelled and its fulfilments shipped. */
  const rowsOf = async (name: string, shop = s) => shop.t_pool_rows(`select l.quantity, l.unit_price_minor::text price,
      coalesce((select sum(rl.quantity) from base.cm__refund_lines rl where rl.order_line_id = l.id and rl.restock_type = 'CANCEL'), 0)::int cancelled,
      coalesce((select sum(rl.quantity) from base.cm__refund_lines rl where rl.order_line_id = l.id and rl.restock_type <> 'CANCEL'), 0)::int returned,
      coalesce((select sum(rl.amount_minor + rl.tax_minor) from base.cm__refund_lines rl where rl.order_line_id = l.id), 0)::text money,
      coalesce((select sum(fl.quantity) from base.cm__fulfillment_lines fl where fl.order_line_id = l.id), 0)::int shipped
    from base.cm__order_lines l join base.cm__orders o on o.id = l.order_id where l.org_id = $1 and o.display_name = $2 order by l.unit_price_minor desc, l.quantity`, [shop.orgId, name]) as
    Promise<{ quantity: number; price: string; cancelled: number; returned: number; money: string; shipped: number }[]>;
  const fulfillable = async (name: string) => (await orderCreated(s, name)).line_items.reduce((n, l) => n + Number(l.fulfillable_quantity), 0);
  const ship = (id: number, lineId: number, quantity: number) => [{ id: `gid://shopify/Fulfillment/${id}`, status: "SUCCESS", fulfillmentLineItems: { nodes: [{ lineItem: { id: `gid://shopify/LineItem/${lineId}` }, quantity }] } }];
  const cancel = (lineId: number, q: number, sub: string, t: string) => ({ ...refundLine(lineId, q, sub, t), restockType: "CANCEL" });
  const ret = (lineId: number, q: number, sub: string, t: string) => ({ ...refundLine(lineId, q, sub, t), restockType: "RETURN" });
  const freight = { nodes: [{ title: "Freight", originalPriceSet: money("10.00"), discountedPriceSet: money("10.00"), taxLines: tax("1.00") }] };
  before(async () => {
    s = await mockShop("inv");
    b = await mockShop("inw");
    await importBulk(s, [
      // #1: two 9.60 items with 1.60 tax inside each; one returned at its stated 9.60 (1.60 tax), an 8.50 label fee kept, 1.10 paid.
      order(4001, { displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("19.20"), totalTaxSet: money("3.20"), transactions: [sale(94001, "19.20")],
        refunds: [refund(94011, "1.10", { refundLineItems: { nodes: [refundLine(96001, 1, "9.60", "1.60")] } })] }),
      line(96001, 4001, "Tee", 2, "9.60", { taxLines: tax("3.20") }),
      // #1, the tax-exclusive witness: two 8.00 items with 1.60 tax on top each; one returned (8.00 + 1.60), an 8.50 fee kept, 1.10 paid.
      order(4002, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("19.20"), totalTaxSet: money("3.20"), transactions: [sale(94002, "19.20")],
        refunds: [refund(94012, "1.10", { refundLineItems: { nodes: [refundLine(96002, 1, "8.00", "1.60")] } })] }),
      line(96002, 4002, "Tee", 2, "8.00", { taxLines: tax("3.20") }),
      // #1, freight: a 100.00 book, a 2.00 marker and 10.00 freight with 1.00 tax (113.00); the marker and all the freight back (13.00), a 5.00 fee kept, 8.00 paid.
      order(4003, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("113.00"), totalShippingPriceSet: money("10.00"), totalTaxSet: money("1.00"),
        transactions: [sale(94003, "113.00")], shippingLines: freight,
        refunds: [refund(94013, "8.00", { refundLineItems: { nodes: [refundLine(96013, 1, "2.00", "0.00")] }, refundShippingLines: { nodes: [refundShipping("10.00", "1.00")] } })] }),
      line(96003, 4003, "Book", 1, "100.00"),
      line(96013, 4003, "Marker", 1, "2.00"),
      // #1, control: the same refund paid in full (13.00).
      order(4004, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("113.00"), totalShippingPriceSet: money("10.00"), totalTaxSet: money("1.00"),
        transactions: [sale(94004, "113.00")], shippingLines: freight,
        refunds: [refund(94014, "13.00", { refundLineItems: { nodes: [refundLine(96014, 1, "2.00", "0.00")] }, refundShippingLines: { nodes: [refundShipping("10.00", "1.00")] } })] }),
      line(96004, 4004, "Book", 1, "100.00"),
      line(96014, 4004, "Marker", 1, "2.00"),
      // #1, a fee and then part of the freight: a 10.00 tee (1.00 tax on top) back less a 10.50 fee (0.50 paid), then 5.00 of the 10.00 freight and
      // 0.50 of its 1.00 tax paid in full; a 100.00 book stays. The freight left is 5.00 and 0.50 tax: the tee's tax is not the freight's.
      order(4005, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("122.00"), totalShippingPriceSet: money("10.00"), totalTaxSet: money("2.00"),
        transactions: [sale(94005, "122.00")], shippingLines: freight,
        refunds: [refund(94015, "0.50", { refundLineItems: { nodes: [refundLine(96015, 1, "10.00", "1.00")] } }),
          refund(94025, "5.50", { refundShippingLines: { nodes: [refundShipping("5.00", "0.50")] } }, "2026-10-03T10:00:00Z")] }),
      line(96005, 4005, "Book", 1, "100.00"),
      line(96015, 4005, "Tee", 1, "10.00", { taxLines: tax("1.00") }),
      // #2: a 120.00 throw with 20.00 tax inside and an exempt 100.00 book, a 5.00 tip (225.00); the file states the tax is included.
      order(4101, { displayFinancialStatus: "PAID", taxesIncluded: true, totalPriceSet: money("225.00"), totalTaxSet: money("20.00"), totalTipReceivedSet: money("5.00"),
        transactions: [sale(94101, "225.00")] }),
      line(96101, 4101, "Throw", 1, "120.00", { taxLines: tax("20.00") }),
      line(96111, 4101, "Book", 1, "100.00"),
      // #3: three 9.99 caps with 5.00 tax inside, two shipped; one refund cancels the unshipped cap and returns a shipped one. Cancellation first ...
      ...[[4201, [cancel(96201, 1, "9.99", "1.67"), ret(96201, 1, "9.99", "1.67")]], [4202, [ret(96202, 1, "9.99", "1.67"), cancel(96202, 1, "9.99", "1.67")]]].flatMap(([id, nodes]) => [
        order(id as number, { displayFinancialStatus: "PARTIALLY_REFUNDED", displayFulfillmentStatus: "FULFILLED", taxesIncluded: true, totalPriceSet: money("29.97"), totalTaxSet: money("5.00"),
          transactions: [sale(id as number, "29.97")], fulfillments: ship(id as number, 96000 + (id as number) - 4000, 2),
          refunds: [refund(90000 + (id as number), "19.98", { refundLineItems: { nodes } })] }),
        line(96000 + (id as number) - 4000, id as number, "Cap", 3, "9.99", { taxLines: tax("5.00") })]),
      // ... and the same with tax on top (three 10.00 caps, 1.00 tax each: one stored row), in both orders.
      ...[[4203, [cancel(96203, 1, "10.00", "1.00"), ret(96203, 1, "10.00", "1.00")]], [4204, [ret(96204, 1, "10.00", "1.00"), cancel(96204, 1, "10.00", "1.00")]]].flatMap(([id, nodes]) => [
        order(id as number, { displayFinancialStatus: "PARTIALLY_REFUNDED", displayFulfillmentStatus: "FULFILLED", totalPriceSet: money("33.00"), totalTaxSet: money("3.00"),
          transactions: [sale(id as number, "33.00")], fulfillments: ship(id as number, 96000 + (id as number) - 4000, 2),
          refunds: [refund(90000 + (id as number), "22.00", { refundLineItems: { nodes } })] }),
        line(96000 + (id as number) - 4000, id as number, "Cap", 3, "10.00", { taxLines: tax("3.00") })]),
      // #4: three 9.99 caps with 5.00 tax inside, one cancelled, the other two shipped; the file states no fulfilment status ...
      order(4301, { displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("29.97"), totalTaxSet: money("5.00"),
        transactions: [sale(94301, "29.97")], fulfillments: ship(94301, 96301, 2), refunds: [refund(94311, "9.99", { refundLineItems: { nodes: [cancel(96301, 1, "9.99", "1.67")] } })] }),
      line(96301, 4301, "Cap", 3, "9.99", { taxLines: tax("5.00") }),
      // ... and with tax on top, one of three cancelled and one of the two left shipped: partial.
      order(4302, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("33.00"), totalTaxSet: money("3.00"),
        transactions: [sale(94302, "33.00")], fulfillments: ship(94302, 96302, 1), refunds: [refund(94312, "11.00", { refundLineItems: { nodes: [cancel(96302, 1, "10.00", "1.00")] } })] }),
      line(96302, 4302, "Cap", 3, "10.00", { taxLines: tax("3.00") }),
    ]);
    const res = await s.app.request(`/admin/v1/orgs/${s.orgId}/orders/export.csv`, { headers: { authorization: `Bearer ${s.token}` } });
    assert.equal(res.status, 200);
    const text = await res.text();
    // Every order goes round, the fee kept ones too (#4001-#4005).
    const read = readInputs({ orders: ["orders.csv"] }, await currencyOf(b), () => text);
    assert.deepEqual(read.drafts.errors, []);
    const report = await runImport(read.drafts, { api: appApi(b.app, b.orgId, b.token), dryRun: false, by: "test", record: false });
    assert.equal(report.errors.length, 0, JSON.stringify(report.errors));
  });
  after(async () => { await s.dropAll(); await b.dropAll(); });

  test("#1: after one 9.60 item came back at its stated 9.60 less an 8.50 fee, the other quotes 9.60 with 1.60 tax (tax inside, and on top)", async () => {
    assert.deepEqual(await quote("#4001", { line: "Tee", quantity: 1 }), { amount: "960", tax: "160", freight: "0" });
    assert.deepEqual(await quote("#4002", { line: "Tee", quantity: 1 }), { amount: "960", tax: "160", freight: "0" });
  });
  test("#1: refunds/create shows the item back at its stated 9.60 and 1.60 tax, the fee as a discrepancy", async () => {
    for (const [name, subtotal] of [["#4001", 9.6], ["#4002", 8]] as const) {
      const body = await refundBody(name);
      assert.deepEqual(body.refund_line_items.map((l) => [l.quantity, l.subtotal, l.total_tax]), [[1, subtotal, 1.6]], name);
      assert.deepEqual(body.order_adjustments.map((a) => [a.kind, a.amount]), [["refund_discrepancy", "8.50"]], name);
    }
  });
  test("#1: after the freight came back less a 5.00 fee, none of it or its tax is offered again, and the book quotes 100.00", async () => {
    for (const name of ["#4003", "#4004"]) {
      assert.deepEqual(await quote(name, { freight: true }), { amount: "0", tax: "0", freight: "0" }, name);
      assert.deepEqual(await quote(name, { line: "Book" }), { amount: "10000", tax: "0", freight: "0" }, name);
      const body = await refundBody(name);
      assert.deepEqual(body.order_adjustments.find((a) => a.kind === "shipping_refund"), { ...body.order_adjustments.find((a) => a.kind === "shipping_refund"), amount: "-10.00", tax_amount: "-1.00" }, name);
    }
  });
  test("#1: after a fee kept on a tee's refund and half the freight back, the freight left quotes 5.00 and its 0.50 tax", async () => {
    assert.deepEqual(await quote("#4005", { freight: true }), { amount: "550", tax: "50", freight: "500" });
    assert.deepEqual(await quote("#4005", { line: "Book" }), { amount: "10000", tax: "0", freight: "0" });
  });
  test("#2: a stated tax-included order with a 5.00 tip quotes the exempt book at 100.00 with no tax and the throw at 120.00, in both shops", async () => {
    for (const shop of [s, b]) {
      assert.deepEqual(await quote("#4101", { line: "Book" }, shop), { amount: "10000", tax: "0", freight: "0" });
      assert.equal((await quote("#4101", { line: "Throw" }, shop)).amount, "12000");
    }
  });
  test("#3: a refund that cancels one cap and returns another stores one cancellation and two shipments whatever the entries' order, none fulfillable", async () => {
    for (const [first, second] of [["#4201", "#4202"], ["#4203", "#4204"]]) {
      const rows = await rowsOf(first);
      assert.deepEqual(await rowsOf(second), rows, `${first} / ${second}`);
      assert.deepEqual(rows.filter((r) => r.shipped + r.cancelled > r.quantity), [], first);
      assert.deepEqual([rows.reduce((n, r) => n + r.cancelled, 0), rows.reduce((n, r) => n + r.returned, 0), rows.reduce((n, r) => n + r.shipped, 0)], [1, 1, 2], first);
      assert.deepEqual([await fulfillable(first), await fulfillable(second)], [0, 0], first);
    }
  });
  test("#3 through orders/export.csv: shop B stores the same rows (a line in two parts at one price is one line in the file)", async () => {
    for (const name of ["#4201", "#4202", "#4203", "#4204"]) assert.deepEqual(await rowsOf(name, b), await rowsOf(name), name);
  });
  test("#4: with no fulfilment status in the file, an order whose units left after a cancellation all shipped is fulfilled; one with a unit left is partial", async () => {
    assert.deepEqual([(await orderOf(s, "#4301")).status, (await orderOf(s, "#4302")).status], ["fulfilled", "partial"]);
    assert.equal((await orderCreated(s, "#4301")).fulfillment_status, "fulfilled");
    assert.deepEqual([await fulfillable("#4301"), await fulfillable("#4302")], [0, 1]);
  });
  test("every money invariant holds", async () => {
    assert.deepEqual(await violations(s), []);
    assert.deepEqual(await violations(b), []);
  });
});

describe("model: with or without a tip, each line quotes what Shopify charged for it, under each tax convention and through orders/export.csv (Codex IMPREV5 #2)", () => {
  const seed = Number(process.env.IMPORT_PROPERTY_SEED ?? 20261212);
  const count = Number(process.env.IMPORT_TIP_ORDERS ?? 60);
  let a: MockShop;
  let b: MockShop;
  /** Each line's whole quote as Shopify charged it (title "Tip <line id>"), and its order. */
  const charged = new Map<string, { order: string; money: bigint }>();
  before(async () => {
    let x = (seed ^ 0x5bd1e995) >>> 0;
    const rnd = () => { x = (x + 0x6d2b79f5) >>> 0; let t = x; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const int = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));
    const pick = <T,>(xs: T[]) => xs[int(0, xs.length - 1)];
    const cents = (n: bigint) => `${n / 100n}.${(n % 100n).toString().padStart(2, "0")}`;
    const out: Row[] = [];
    for (let k = 0; k < count; k++) {
      const id = 47000 + k;
      // The convention the file states: tax inside the prices, tax on top, or none stated (a plain file; the importer infers it). A plain file with a
      // tip and tax inside cannot be told from one with tax on top, so a plain file's tax is on top when it has a tip.
      const stated = pick(["inside", "on top", "plain"] as const);
      const tip = rnd() < 0.5 ? BigInt(int(1, 900)) : 0n;
      const inside = stated === "inside" || (stated === "plain" && !tip && rnd() < 0.5);
      const rate = BigInt(pick([2000, 1000, 1300, 500]));
      const lines = Array.from({ length: int(2, 3) }, (_, j) => {
        const q = BigInt(int(1, 4));
        const after = BigInt(pick([99, 999, 1000, 12000, int(1, 5000)])) * q;
        const taxed = j === 0 || rnd() < 0.5;
        const t = !taxed ? 0n : inside ? (after * rate * 2n + 10000n + rate) / (2n * (10000n + rate)) : (after * rate + 5000n) / 10000n;
        return { lineId: 470000 + k * 10 + j, q, after, t };
      });
      const goods = lines.reduce((n, l) => n + l.after + (inside ? 0n : l.t), 0n);
      const orderTax = lines.reduce((n, l) => n + l.t, 0n);
      out.push(order(id, { displayFinancialStatus: "PAID", ...(stated === "plain" ? {} : { taxesIncluded: inside }), totalPriceSet: money(cents(goods + tip)),
        totalTaxSet: money(cents(orderTax)), ...(tip ? { totalTipReceivedSet: money(cents(tip)) } : {}), transactions: [sale(id, cents(goods + tip))] }));
      for (const l of lines) {
        out.push(line(l.lineId, id, `Tip ${l.lineId}`, Number(l.q), cents(l.after / l.q), { taxLines: l.t ? tax(cents(l.t)) : [] }));
        charged.set(`Tip ${l.lineId}`, { order: `#${id}`, money: inside ? l.after : l.after + l.t });
      }
    }
    a = await mockShop("inx");
    b = await mockShop("iny");
    await importBulk(a, out);
    const res = await a.app.request(`/admin/v1/orgs/${a.orgId}/orders/export.csv`, { headers: { authorization: `Bearer ${a.token}` } });
    assert.equal(res.status, 200);
    const text = await res.text();
    const { drafts } = readInputs({ orders: ["orders.csv"] }, await currencyOf(b), () => text);
    assert.deepEqual(drafts.errors, []);
    const report = await runImport(drafts, { api: appApi(b.app, b.orgId, b.token), dryRun: false, by: "test", record: false });
    assert.equal(report.errors.length, 0, JSON.stringify(report.errors));
  });
  after(async () => { await a?.dropAll(); await b?.dropAll(); });

  for (const [label, shop] of [["shop A", () => a], ["shop B, after orders/export.csv", () => b]] as const) {
    test(`${label}: each line's units quote what Shopify charged for them, its tax and nothing of a tip`, async () => {
      const s = shop();
      const rows = await s.t_pool_rows(`select o.id "order", l.id, l.product_title title, l.quantity from base.cm__order_lines l join base.cm__orders o on o.id = l.order_id where l.org_id = $1`, [s.orgId]) as
        { order: string; id: string; title: string; quantity: number }[];
      const wrong: Row[] = [];
      for (const [title, want] of charged) {
        const mine = rows.filter((r) => r.title === title);
        const r = (await suggestRefund(s.db, s.orgId, mine[0].order, { refundLineItems: mine.map((m) => ({ lineItemId: m.id, quantity: m.quantity, restockType: "NO_RESTOCK" as const, locationId: null })) })).suggestedRefund;
        if (r.amountMinor !== want.money.toString()) wrong.push({ order: want.order, title, want: want.money.toString(), got: r.amountMinor, tax: r.totalTaxMinor });
      }
      assert.deepEqual(wrong, []);
    });
    test(`${label}: every money invariant holds`, async () => {
      assert.deepEqual(await violations(shop()), []);
    });
  }
});

describe("downward-edited overpaid Shopify order with negative totalOutstandingSet", () => {
  let s: MockShop;
  before(async () => {
    s = await mockShop("imp_overpaid");
    // Buyer paid $60.00, merchant edited the order down to $45.00 before issuing the refund:
    // Shopify GraphQL totalOutstandingSet reports "-15.00".
    await importBulk(s, [
      order(78001, {
        displayFinancialStatus: "PAID",
        totalPriceSet: money("45.00"),
        subtotalPriceSet: money("45.00"),
        currentTotalPriceSet: money("45.00"),
        totalOutstandingSet: money("-15.00"),
        transactions: [sale(78101, "60.00")],
      }),
      line(78201, 78001, "Hardcover Storybook", 1, "45.00"),
    ]);
  });
  after(async () => { await s?.dropAll(); });

  test("clamps negative outstandingMinor to 0, preserves capturedMinor and totalMinor, and satisfies check-invariants.sql", async () => {
    // Direct input validation also clamps negative outstandingMinor cleanly to 0n.
    const parsed = orderImportInput({
      sourceIdentifier: "overpaid-direct-test",
      currency: "USD",
      processedAt: "2026-10-09T10:00:00Z",
      financialStatus: "PAID",
      lineItems: [{ title: "Hardcover Storybook", quantity: 1, priceMinor: 4500 }],
      totalMinor: 4500,
      outstandingMinor: -1500,
    });
    assert.equal(parsed.outstandingMinor, 0n);

    const row = await s.one<Row>(
      "select total_minor::text total, captured_minor::text captured, refunded_minor::text refunded, financial_status status, shopify_history from base.cm__orders where org_id = $1 and display_name = '#78001'",
      [s.orgId],
    );
    assert.equal(row.total, "4500");
    assert.equal(row.captured, "6000");
    assert.equal(row.refunded, "0");
    assert.equal(row.status, "paid");
    assert.equal((row.shopify_history as Record<string, unknown>).outstandingMinor, 0);
    assert.deepEqual(await violations(s), []);
  });
});

describe("Codex IMPREV6, its exact inputs (round 10)", () => {
  // The class is closed by src/importer/import-model.test.ts; these are Codex's own five witnesses, imported into shop A and, through
  // orders/export.csv, into shop B.
  let s: MockShop;
  let b: MockShop;
  const at = (day: number) => `2026-09-0${day}T10:00:00Z`;
  const refund = (id: number, total: string, fields: Row, day = 2) => ({ id: `gid://shopify/Refund/${id}`, createdAt: at(day), totalRefundedSet: money(total), ...fields });
  const ship = (id: number, lineId: number, quantity: number, day: number) =>
    ({ id: `gid://shopify/Fulfillment/${id}`, status: "SUCCESS", createdAt: at(day), fulfillmentLineItems: { nodes: [{ lineItem: { id: `gid://shopify/LineItem/${lineId}` }, quantity }] } });
  const entry = (lineId: number, type: string, sub: string, t: string) => ({ ...refundLine(lineId, 1, sub, t), restockType: type });
  const orderOf = (shop: MockShop, name: string) => shop.one<{ id: string; legacy: string; number: number }>(
    "select id, legacy_id::text legacy, number from base.cm__orders where org_id = $1 and display_name = $2", [shop.orgId, name]);
  const rowsOf = async (shop: MockShop, name: string, title: string) => await shop.t_pool_rows(`select l.id, l.quantity,
      coalesce((select sum(rl.quantity) from base.cm__refund_lines rl where rl.order_line_id = l.id), 0)::int refunded,
      coalesce((select sum(rl.quantity) from base.cm__refund_lines rl where rl.order_line_id = l.id and rl.restock_type = 'RETURN'), 0)::int returned,
      coalesce((select sum(fl.quantity) from base.cm__fulfillment_lines fl where fl.order_line_id = l.id), 0)::int shipped
    from base.cm__order_lines l join base.cm__orders o on o.id = l.order_id where o.org_id = $1 and o.display_name = $2 and l.product_title = $3 order by l.id`,
    [shop.orgId, name, title]) as { id: string; quantity: number; refunded: number; returned: number; shipped: number }[];
  /** The current total on Admin REST, Admin GraphQL and orders/updated. */
  const current = async (shop: MockShop, name: string) => {
    const o = await orderOf(shop, name);
    const rest = await (await shop.app.request(`/admin/v1/orgs/${shop.orgId}/orders/${o.number}`, { headers: { authorization: `Bearer ${shop.token}` } })).json() as { order: { currentTotalMinor: string } };
    const gql = await (await shop.app.request(`/admin/api/${API_VERSION}/graphql.json`, { method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": shop.token },
      body: JSON.stringify({ query: `{ order(id: "gid://shopify/Order/${o.legacy}") { currentTotalPriceSet { shopMoney { amount } } } }` }) })).json() as { data: { order: { currentTotalPriceSet: { shopMoney: { amount: string } } } } };
    const hook = await renderPayload({ db: shop.db, orgId: shop.orgId, topic: "orders/updated", shopDomain: "x.myshopify.com", metafieldNamespaces: [], at: new Date() }, { id: o.legacy }) as Row;
    return [rest.order.currentTotalMinor, gql.data.order.currentTotalPriceSet.shopMoney.amount, hook.current_total_price];
  };
  /** A preview of `units` of each named line (by title), as `type`: its amount and tax, or the refusal's status. */
  const preview = async (shop: MockShop, name: string, title: string, units: number, type: "RETURN" | "NO_RESTOCK") => {
    const o = await orderOf(shop, name);
    let want = units;
    const items = (await rowsOf(shop, name, title)).flatMap((r) => {
      const room = type === "RETURN" ? Math.min(r.shipped - r.returned, r.quantity - r.refunded) : r.quantity - r.refunded;
      const q = Math.min(want, Math.max(0, room)); want -= q;
      return q ? [{ lineItemId: r.id, quantity: q, restockType: type, locationId: null }] : [];
    });
    if (want > 0) { const [r] = await rowsOf(shop, name, title); items.push({ lineItemId: r.id, quantity: want, restockType: type, locationId: null }); }
    try {
      const q = (await suggestRefund(shop.db, shop.orgId, o.id, { refundLineItems: items })).suggestedRefund;
      return { amount: q.amountMinor, tax: q.totalTaxMinor };
    } catch (e) { return { status: (e as { status?: number }).status }; }
  };
  const refundHook = async (shop: MockShop, name: string) => {
    const o = await orderOf(shop, name);
    const { id } = await shop.one<{ id: string }>("select id from base.cm__refunds where order_id = $1 order by created_at limit 1", [o.id]);
    const body = await renderPayload({ db: shop.db, orgId: shop.orgId, topic: "refunds/create", shopDomain: "x.myshopify.com", metafieldNamespaces: [], at: new Date() }, { id: o.legacy, refundId: id }) as
      { refund_line_items: { quantity: number; restock_type: string; subtotal: number; total_tax: number; line_item: { title: string } }[] };
    return body.refund_line_items.map((x) => ({ title: x.line_item.title, units: x.quantity, type: x.restock_type, subtotal: x.subtotal, tax: x.total_tax }))
      .sort((x, y) => `${x.title}${x.type}`.localeCompare(`${y.title}${y.type}`));
  };
  const freight = { nodes: [{ title: "Freight", originalPriceSet: money("10.00"), discountedPriceSet: money("10.00"), taxLines: tax("1.00") }] };
  let reimport: unknown[] = [];

  before(async () => {
    s = await mockShop("inz");
    b = await mockShop("ioa");
    await importBulk(s, [
      // #1: two items at 9.60 with 1.60 tax inside each; one refunded at its stated value less an 8.50 fee (1.10 paid). Current: 9.60.
      order(6101, { displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("19.20"), totalTaxSet: money("3.20"), transactions: [sale(96101, "19.20")],
        refunds: [refund(96111, "1.10", { refundLineItems: { nodes: [refundLine(97101, 1, "9.60", "1.60")] } })] }),
      line(97101, 6101, "Item", 2, "9.60", { taxLines: tax("3.20") }),
      // ... with tax on top: 10.00 + 1.00 each, 11.00 back stated, 2.50 paid. Current: 11.00.
      order(6102, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("22.00"), totalTaxSet: money("2.00"), transactions: [sale(96102, "22.00")],
        refunds: [refund(96112, "2.50", { refundLineItems: { nodes: [refundLine(97102, 1, "10.00", "1.00")] } })] }),
      line(97102, 6102, "Item", 2, "10.00", { taxLines: tax("2.00") }),
      // #1 and #2, freight: an exempt 100.00 book, a 2.00 marker, 10.00 freight with 1.00 tax; the marker and all the freight back, 8.00 paid after
      // a 5.00 fee. Current: 100.00, in both shops.
      order(6103, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("113.00"), totalShippingPriceSet: money("10.00"), totalTaxSet: money("1.00"),
        transactions: [sale(96103, "113.00")], shippingLines: freight,
        refunds: [refund(96113, "8.00", { refundLineItems: { nodes: [refundLine(97113, 1, "2.00", "0.00")] }, refundShippingLines: { nodes: [refundShipping("10.00", "1.00")] } })] }),
      line(97103, 6103, "Book", 1, "100.00"),
      line(97113, 6103, "Marker", 1, "2.00"),
      // #3: three caps at 9.99 with 5.00 tax inside the line (two stored prices); one shipped and returned for 9.99 with 1.66 tax.
      order(6104, { displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("29.97"), totalTaxSet: money("5.00"), transactions: [sale(96104, "29.97")],
        fulfillments: [ship(96104, 97104, 1, 1)], refunds: [refund(96114, "9.99", { refundLineItems: { nodes: [entry(97104, "RETURN", "9.99", "1.66")] } })] }),
      line(97104, 6104, "Cap", 3, "9.99", { taxLines: tax("5.00") }),
      // #4: four caps at 10.00, one shipped on 1 Sep; on 2 Sep one refund of two, NO_RESTOCK then RETURN (and, #6106, RETURN then NO_RESTOCK);
      // another shipped on 4 Sep.
      ...[6105, 6106].flatMap((id) => [
        order(id, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("40.00"), transactions: [sale(id + 90000, "40.00")],
          fulfillments: [ship(id + 90000, id + 91000, 1, 1), ship(id + 90500, id + 91000, 1, 4)],
          refunds: [refund(id + 90010, "20.00", { refundLineItems: { nodes: id === 6105
            ? [entry(id + 91000, "NO_RESTOCK", "10.00", "0.00"), entry(id + 91000, "RETURN", "10.00", "0.00")]
            : [entry(id + 91000, "RETURN", "10.00", "0.00"), entry(id + 91000, "NO_RESTOCK", "10.00", "0.00")] } })] }),
        line(id + 91000, id, "Cap", 4, "10.00"),
      ]),
      // #5: two lamps at 42.00 with 14.00 tax inside the line, an exempt 30.00 book, a 3.00 tip; one lamp back for 42.00 with 7.00 tax.
      order(6107, { displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("117.00"), totalTaxSet: money("14.00"), totalTipReceivedSet: money("3.00"),
        transactions: [sale(96107, "117.00")], refunds: [refund(96117, "42.00", { refundLineItems: { nodes: [refundLine(97107, 1, "42.00", "7.00")] } })] }),
      line(97107, 6107, "Lamp", 2, "42.00", { taxLines: tax("14.00") }),
      line(97117, 6107, "Book", 1, "30.00"),
    ]);
    const res = await s.app.request(`/admin/v1/orgs/${s.orgId}/orders/export.csv`, { headers: { authorization: `Bearer ${s.token}` } });
    assert.equal(res.status, 200);
    const csv = await res.text();
    const read = readInputs({ orders: ["orders.csv"] }, await currencyOf(b), () => csv);
    reimport = [...read.drafts.errors, ...(await runImport(read.drafts, { api: appApi(b.app, b.orgId, b.token), dryRun: false, by: "test", record: false })).errors];
  });
  after(async () => { await s?.dropAll(); await b?.dropAll(); });

  test("#2: orders/export.csv, fee kept orders and all, imports into shop B", () => {
    assert.deepEqual(reimport, []);
  });
  for (const [label, shop] of [["shop A", () => s], ["shop B", () => b]] as const) {
    test(`${label} #1: the current total after a fee takes off what the refund stated, on every surface`, async () => {
      assert.deepEqual(await current(shop(), "#6101"), ["960", "9.6", "9.60"]);
      assert.deepEqual(await current(shop(), "#6102"), ["1100", "11.0", "11.00"]);
      assert.deepEqual(await current(shop(), "#6103"), ["10000", "100.0", "100.00"]);
    });
    test(`${label} #3: the return sits on a row that shipped, and no second return is quoted`, async () => {
      for (const r of await rowsOf(shop(), "#6104", "Cap")) assert.ok(r.returned <= r.shipped, JSON.stringify(r));
      assert.deepEqual(await preview(shop(), "#6104", "Cap", 1, "RETURN"), { status: 409 });
    });
    test(`${label} #4: a kept unit stays NO_RESTOCK and the 4 Sep shipment can come back for 10.00, whatever the entries' order`, async () => {
      for (const name of ["#6105", "#6106"]) {
        assert.deepEqual(await refundHook(shop(), name), [
          { title: "Cap", units: 1, type: "no_restock", subtotal: 10, tax: 0 }, { title: "Cap", units: 1, type: "return", subtotal: 10, tax: 0 }], name);
        assert.deepEqual(await preview(shop(), name, "Cap", 1, "RETURN"), { amount: "1000", tax: "0" }, name);
      }
    });
    test(`${label} #5: a tip leaves each lamp its 7.00 tax: placed, refunded and quoted`, async () => {
      const o = await orderOf(shop(), "#6107");
      const placed = await renderPayload({ db: shop().db, orgId: shop().orgId, topic: "orders/updated", shopDomain: "x.myshopify.com", metafieldNamespaces: [], at: new Date() }, { id: o.legacy }) as
        { line_items: { title: string; tax_lines: { price: string }[] }[] };
      assert.deepEqual(placed.line_items.map((l) => [l.title, l.tax_lines.map((t) => t.price)]), [["Lamp", ["14.00"]], ["Book", []]]);
      assert.deepEqual(await refundHook(shop(), "#6107"), [{ title: "Lamp", units: 1, type: "no_restock", subtotal: 42, tax: 7 }]);
      assert.deepEqual(await preview(shop(), "#6107", "Lamp", 1, "NO_RESTOCK"), { amount: "4200", tax: "700" });
      assert.deepEqual(await preview(shop(), "#6107", "Book", 1, "NO_RESTOCK"), { amount: "3000", tax: "0" });
      assert.deepEqual(await current(shop(), "#6107"), ["7500", "75.0", "75.00"]);
    });
    test(`${label}: every money invariant holds`, async () => {
      assert.deepEqual(await violations(shop()), []);
    });
  }
});

describe("downward-edited overpaid Shopify order with negative totalOutstandingSet", () => {
  let s: MockShop;
  before(async () => {
    s = await mockShop("imp_overpaid");
    // Buyer paid $60.00, merchant edited the order down to $45.00 before issuing the refund:
    // Shopify GraphQL totalOutstandingSet reports "-15.00".
    await importBulk(s, [
      order(78001, {
        displayFinancialStatus: "PAID",
        totalPriceSet: money("45.00"),
        subtotalPriceSet: money("45.00"),
        currentTotalPriceSet: money("45.00"),
        totalOutstandingSet: money("-15.00"),
        transactions: [sale(78101, "60.00")],
      }),
      line(78201, 78001, "Hardcover Storybook", 1, "45.00"),
    ]);
  });
  after(async () => { await s?.dropAll(); });

  test("clamps negative outstandingMinor to 0, preserves capturedMinor and totalMinor, and satisfies check-invariants.sql", async () => {
    // Direct input validation also clamps negative outstandingMinor cleanly to 0n.
    const parsed = orderImportInput({
      sourceIdentifier: "overpaid-direct-test",
      currency: "USD",
      processedAt: "2026-10-09T10:00:00Z",
      financialStatus: "PAID",
      lineItems: [{ title: "Hardcover Storybook", quantity: 1, priceMinor: 4500 }],
      totalMinor: 4500,
      outstandingMinor: -1500,
    });
    assert.equal(parsed.outstandingMinor, 0n);

    const row = await s.one<Row>(
      "select total_minor::text total, captured_minor::text captured, refunded_minor::text refunded, financial_status status, shopify_history from base.cm__orders where org_id = $1 and display_name = '#78001'",
      [s.orgId],
    );
    assert.equal(row.total, "4500");
    assert.equal(row.captured, "6000");
    assert.equal(row.refunded, "0");
    assert.equal(row.status, "paid");
    assert.equal((row.shopify_history as Record<string, unknown>).outstandingMinor, 0);
    assert.deepEqual(await violations(s), []);
  });
});

describe("Codex IMPREV7 #3, its exact inputs: a return comes from a shipment dated on or before it (round 11)", () => {
  // Two units at 9.99 with 3.33 tax inside the line (two stored prices). One ships on 1 Sep, one comes back on 2 Sep (RETURN, 9.99 with 1.67
  // tax), the other ships on 4 Sep: #77001 lists the shipments in date order, #77002 the 4 Sep one first.
  let s: MockShop;
  let b: MockShop;
  const day = (d: number) => `2026-09-0${d}T10:00:00Z`;
  const ship = (id: number, lineId: number, d: number) =>
    ({ id: `gid://shopify/Fulfillment/${id}`, status: "SUCCESS", createdAt: day(d), fulfillmentLineItems: { nodes: [{ lineItem: { id: `gid://shopify/LineItem/${lineId}` }, quantity: 1 }] } });
  const rowsOf = async (shop: MockShop, name: string) => await shop.t_pool_rows(`select l.id,
      (select min(f.created_at)::date::text from base.cm__fulfillment_lines fl join base.cm__fulfillments f on f.id = fl.fulfillment_id where fl.order_line_id = l.id) shipped,
      (select min(r.created_at)::date::text from base.cm__refund_lines rl join base.cm__refunds r on r.id = rl.refund_id where rl.order_line_id = l.id and rl.restock_type = 'RETURN') returned
    from base.cm__order_lines l join base.cm__orders o on o.id = l.order_id where o.org_id = $1 and o.display_name = $2 order by l.id`, [shop.orgId, name]) as
    { id: string; shipped: string | null; returned: string | null }[];
  const previewOne = async (shop: MockShop, name: string, lineItemId: string) => {
    const { id } = await shop.one<{ id: string }>("select id from base.cm__orders where org_id = $1 and display_name = $2", [shop.orgId, name]);
    try {
      const q = (await suggestRefund(shop.db, shop.orgId, id, { refundLineItems: [{ lineItemId, quantity: 1, restockType: "RETURN", locationId: null }] })).suggestedRefund;
      return { amount: q.amountMinor, tax: q.totalTaxMinor };
    } catch (e) { return { status: (e as { status?: number }).status }; }
  };
  let reimport: unknown[] = [];
  before(async () => {
    s = await mockShop("iob");
    b = await mockShop("ioc");
    await importBulk(s, [77001, 77002].flatMap((id) => [
      order(id, { displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("19.98"), totalTaxSet: money("3.33"), transactions: [sale(id + 100, "19.98")],
        fulfillments: id === 77001 ? [ship(id + 200, id + 300, 1), ship(id + 201, id + 300, 4)] : [ship(id + 201, id + 300, 4), ship(id + 200, id + 300, 1)],
        refunds: [{ id: `gid://shopify/Refund/${id + 400}`, createdAt: day(2), totalRefundedSet: money("9.99"),
          refundLineItems: { nodes: [{ ...refundLine(id + 300, 1, "9.99", "1.67"), restockType: "RETURN" }] } }] }),
      line(id + 300, id, "Cap", 2, "9.99", { taxLines: tax("3.33") }),
    ]).concat([
      // #77003: two returns around two shipments: one back on 2 Sep (1.67 tax), the other, shipped on 4 Sep, back on 5 Sep (1.66 tax). Each
      // return sits on a row that had shipped by its date: the 1 Sep shipment covers the 2 Sep return, whichever row the return's tax names.
      order(77003, { displayFinancialStatus: "REFUNDED", taxesIncluded: true, totalPriceSet: money("19.98"), totalTaxSet: money("3.33"), transactions: [sale(77103, "19.98")],
        fulfillments: [ship(77203, 77303, 1), ship(77204, 77303, 4)],
        refunds: [2, 5].map((d, n) => ({ id: `gid://shopify/Refund/${77403 + n}`, createdAt: day(d), totalRefundedSet: money("9.99"),
          refundLineItems: { nodes: [{ ...refundLine(77303, 1, "9.99", n ? "1.66" : "1.67"), restockType: "RETURN" }] } })) }),
      line(77303, 77003, "Cap", 2, "9.99", { taxLines: tax("3.33") }),
    ]));
    const res = await s.app.request(`/admin/v1/orgs/${s.orgId}/orders/export.csv`, { headers: { authorization: `Bearer ${s.token}` } });
    assert.equal(res.status, 200);
    const csv = await res.text();
    const read = readInputs({ orders: ["orders.csv"] }, await currencyOf(b), () => csv);
    reimport = [...read.drafts.errors, ...(await runImport(read.drafts, { api: appApi(b.app, b.orgId, b.token), dryRun: false, by: "test", record: false })).errors];
  });
  after(async () => { await s?.dropAll(); await b?.dropAll(); });

  test("orders/export.csv imports into shop B", () => {
    assert.deepEqual(reimport, []);
  });
  for (const [label, shop] of [["shop A", () => s], ["shop B", () => b]] as const) {
    for (const name of ["#77001", "#77002"]) {
      test(`${label} ${name}: the 2 Sep return sits on the row shipped on 1 Sep; that row returns no more, the 4 Sep row offers 9.99 with 1.66 tax`, async () => {
        const rows = await rowsOf(shop(), name);
        const early = rows.find((r) => r.shipped === "2026-09-01");
        const late = rows.find((r) => r.shipped === "2026-09-04");
        assert.ok(early && late && early.id !== late.id, JSON.stringify(rows));
        assert.deepEqual([early.returned, late.returned], ["2026-09-02", null]);
        assert.deepEqual(await previewOne(shop(), name, early.id), { status: 409 });
        assert.deepEqual(await previewOne(shop(), name, late.id), { amount: "999", tax: "166" });
      });
    }
    test(`${label} #77003: each of two returns sits on a row shipped by its date, and neither row offers another return`, async () => {
      const rows = await rowsOf(shop(), "#77003");
      assert.deepEqual(rows.map((r) => [r.shipped, r.returned]).sort(), [["2026-09-01", "2026-09-02"], ["2026-09-04", "2026-09-05"]]);
      for (const r of rows) assert.deepEqual(await previewOne(shop(), "#77003", r.id), { status: 409 });
    });
    test(`${label}: every money invariant holds`, async () => {
      assert.deepEqual(await violations(shop()), []);
    });
  }
});

describe("downward-edited overpaid Shopify order with negative totalOutstandingSet", () => {
  let s: MockShop;
  before(async () => {
    s = await mockShop("imp_overpaid");
    // Buyer paid $60.00, merchant edited the order down to $45.00 before issuing the refund:
    // Shopify GraphQL totalOutstandingSet reports "-15.00".
    await importBulk(s, [
      order(78001, {
        displayFinancialStatus: "PAID",
        totalPriceSet: money("45.00"),
        subtotalPriceSet: money("45.00"),
        currentTotalPriceSet: money("45.00"),
        totalOutstandingSet: money("-15.00"),
        transactions: [sale(78101, "60.00")],
      }),
      line(78201, 78001, "Hardcover Storybook", 1, "45.00"),
    ]);
  });
  after(async () => { await s?.dropAll(); });

  test("clamps negative outstandingMinor to 0, preserves capturedMinor and totalMinor, and satisfies check-invariants.sql", async () => {
    // Direct input validation also clamps negative outstandingMinor cleanly to 0n.
    const parsed = orderImportInput({
      sourceIdentifier: "overpaid-direct-test",
      currency: "USD",
      processedAt: "2026-10-09T10:00:00Z",
      financialStatus: "PAID",
      lineItems: [{ title: "Hardcover Storybook", quantity: 1, priceMinor: 4500 }],
      totalMinor: 4500,
      outstandingMinor: -1500,
    });
    assert.equal(parsed.outstandingMinor, 0n);

    const row = await s.one<Row>(
      "select total_minor::text total, captured_minor::text captured, refunded_minor::text refunded, financial_status status, shopify_history from base.cm__orders where org_id = $1 and display_name = '#78001'",
      [s.orgId],
    );
    assert.equal(row.total, "4500");
    assert.equal(row.captured, "6000");
    assert.equal(row.refunded, "0");
    assert.equal(row.status, "paid");
    assert.equal((row.shopify_history as Record<string, unknown>).outstandingMinor, 0);
    assert.deepEqual(await violations(s), []);
  });
});
