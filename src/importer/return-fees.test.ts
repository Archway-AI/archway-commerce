// Retained return fees on an imported order (Shopify dev-store order #1026). A return that keeps a restocking fee or a return
// shipping fee pays less than the goods it takes back, and Shopify adds the fee it kept to the order's totalPriceSet and currentTotalPriceSet. The
// importer must not read that fee as tax. Each order here is synthetic, with #1026's structure and its own numbers; the expected figures are what
// Shopify states for that structure: total = placed + fees, current total = total - what the returns took back, net payment = paid - refunded.
// An even exchange (a RETURN refund that paid nothing, #1027) keeps no fee.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { mockShop, ADMIN_TOKEN } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import "../events/shopify/register.ts";
import { renderPayload } from "../events/shopify/render.ts";
import { appApi } from "./api.ts";
import { readInputs } from "./files.ts";
import { runImport } from "./run.ts";

type Row = Record<string, unknown>;
const INVARIANTS = readFileSync(new URL("../../scripts/check-invariants.sql", import.meta.url), "utf8");
const money = (amount: string) => ({ shopMoney: { amount, currencyCode: "CUR" } });
const tax = (amount: string) => [{ title: "VAT", rate: 0.2, priceSet: money(amount) }];
const order = (id: number, fields: Row) => ({
  id: `gid://shopify/Order/${id}`, name: `#${id}`, email: `fee${id}@example.com`, processedAt: "2026-10-01T10:00:00Z", currencyCode: "CUR",
  totalDiscountsSet: money("0.00"), totalShippingPriceSet: money("0.00"), totalTaxSet: money("0.00"), taxesIncluded: false, ...fields,
});
const line = (id: number, orderId: number, quantity: number, price: string, fields: Row = {}) => ({
  id: `gid://shopify/LineItem/${id}`, __parentId: `gid://shopify/Order/${orderId}`, title: `Board ${id}`, quantity, originalUnitPriceSet: money(price), requiresShipping: true, ...fields,
});
const sale = (id: number, amount: string) => ({ id: `gid://shopify/OrderTransaction/${id}`, kind: "SALE", status: "SUCCESS", gateway: "bogus", amountSet: money(amount) });
const returned = (lineId: number, quantity: number, subtotal: string, lineTax = "0.00") =>
  ({ lineItem: { id: `gid://shopify/LineItem/${lineId}` }, quantity, restockType: "RETURN", subtotalSet: money(subtotal), totalTaxSet: money(lineTax) });
const refund = (id: number, day: number, paid: string, lines: Row[]) =>
  ({ id: `gid://shopify/Refund/${id}`, createdAt: `2026-10-0${day}T10:00:00Z`, totalRefundedSet: money(paid), refundLineItems: { nodes: lines } });

/** Shopify's figures for each order, in minor units: what the oracle compares (scripts/verify/oracle/model.ts MONEY_FIELDS). */
type Figures = { total: number; tax: number; shipping: number; refunded: number; net_payment: number; current_total?: number };
const cases: { name: string; what: string; rows: Row[]; shopify: Figures }[] = [
  {
    name: "#7101", what: "#1026's shape: two boards, one returned with a 105.00 restocking fee and 5.00 return shipping kept (tax excluded)",
    rows: [order(7101, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("1509.90"), transactions: [sale(71011, "1399.90")],
      refunds: [refund(71012, 3, "589.95", [returned(71013, 1, "699.95")])] }), line(71013, 7101, 2, "699.95")],
    shopify: { total: 150990, tax: 0, shipping: 0, refunded: 58995, net_payment: 80995, current_total: 80995 },
  },
  {
    name: "#7102", what: "the same with taxes included: 20% VAT inside the prices, 15.00 restocking and 5.00 return shipping kept",
    rows: [order(7102, { displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, totalPriceSet: money("260.00"), totalTaxSet: money("40.00"), taxLines: tax("40.00"),
      transactions: [sale(71021, "240.00")], refunds: [refund(71022, 3, "100.00", [returned(71023, 1, "120.00", "20.00")])] }),
    line(71023, 7102, 2, "120.00", { taxLines: tax("40.00") })],
    shopify: { total: 26000, tax: 4000, shipping: 0, refunded: 10000, net_payment: 14000, current_total: 14000 },
  },
  {
    name: "#7103", what: "a restocking fee only, on an order with 10% tax added",
    rows: [order(7103, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("230.00"), totalTaxSet: money("20.00"), taxLines: tax("20.00"),
      transactions: [sale(71031, "220.00")], refunds: [refund(71032, 3, "100.00", [returned(71033, 1, "100.00", "10.00")])] }),
    line(71033, 7103, 2, "100.00", { taxLines: tax("20.00") })],
    shopify: { total: 23000, tax: 2000, shipping: 0, refunded: 10000, net_payment: 12000, current_total: 12000 },
  },
  {
    name: "#7104", what: "a return shipping fee only, on an order with shipping",
    rows: [order(7104, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("65.00"), totalShippingPriceSet: money("10.00"), shippingLine: { title: "Standard" },
      transactions: [sale(71041, "60.00")], refunds: [refund(71042, 3, "45.00", [returned(71043, 1, "50.00")])] }),
    line(71043, 7104, 1, "50.00")],
    shopify: { total: 6500, tax: 0, shipping: 1000, refunded: 4500, net_payment: 1500, current_total: 1500 },
  },
  {
    name: "#7105", what: "two returns, each keeping a fee (10.00, then 7.00)",
    rows: [order(7105, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("317.00"), transactions: [sale(71051, "300.00")],
      refunds: [refund(71052, 3, "90.00", [returned(71053, 1, "100.00")]), refund(71054, 4, "93.00", [returned(71053, 1, "100.00")])] }),
    line(71053, 7105, 3, "100.00")],
    shopify: { total: 31700, tax: 0, shipping: 0, refunded: 18300, net_payment: 11700, current_total: 11700 },
  },
  {
    name: "#7106", what: "an even exchange (#1027): the RETURN refund paid nothing, so no fee was kept",
    rows: [order(7106, { displayFinancialStatus: "PAID", totalPriceSet: money("699.95"), transactions: [sale(71061, "699.95")],
      refunds: [refund(71062, 3, "0.00", [returned(71063, 1, "699.95")])] }), line(71063, 7106, 1, "699.95")],
    shopify: { total: 69995, tax: 0, shipping: 0, refunded: 0, net_payment: 69995 },
  },
  {
    name: "#7107", what: "an even exchange and a return that kept 10.00 on one order: only the return's fee is a fee",
    rows: [order(7107, { displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("310.00"), transactions: [sale(71071, "300.00")],
      refunds: [refund(71072, 3, "0.00", [returned(71073, 1, "100.00")]), refund(71074, 4, "90.00", [returned(71073, 1, "100.00")])] }),
    line(71073, 7107, 3, "100.00")],
    shopify: { total: 31000, tax: 0, shipping: 0, refunded: 9000, net_payment: 21000 },
  },
];

let s: MockShop;
const admin = async (path: string) => {
  const res = await s.app.request(`/admin/v1/orgs/${s.orgId}${path}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
  assert.equal(res.status, 200, path);
  return await res.json() as Row & { order: Row & { totals: Record<string, string>; currentTotalMinor: string; legacyId: string } };
};
/** The engine's figures, read as the oracle reads them (scripts/verify/oracle/part.ts engineOrder): the admin order read. */
const engine = async (name: string): Promise<Figures> => {
  const { order: o } = await admin(`/orders/${name.slice(1)}`);
  const t = o.totals;
  return { total: Number(t.totalMinor), tax: Number(t.taxMinor), shipping: Number(t.shippingMinor), refunded: Number(t.refundedMinor),
    net_payment: Number(t.capturedMinor) - Number(t.refundedMinor), current_total: Number(o.currentTotalMinor) };
};

before(async () => {
  s = await mockShop("rfee");
  const { rows: [{ currency }] } = await s.t_pool_rows_raw("select currency from base.cm__shops limit 1");
  const text = cases.flatMap((c) => c.rows).map((r) => JSON.stringify(r).replaceAll("CUR", String(currency))).join("\n");
  const { drafts } = readInputs({ bulk: ["orders.jsonl"] }, String(currency), () => text);
  assert.deepEqual(drafts.errors, []);
  const report = await runImport(drafts, { api: appApi(s.app, s.orgId, ADMIN_TOKEN), dryRun: false, by: "test", record: false });
  assert.deepEqual(report.errors, []);
});
after(async () => { await s.dropAll(); });

describe("an imported return that kept a fee: the fee is no tax, and the totals are Shopify's", () => {
  for (const c of cases) {
    test(`${c.name}: ${c.what}`, async () => {
      const got = await engine(c.name);
      const want = { ...c.shopify, current_total: c.shopify.current_total ?? got.current_total };
      assert.deepEqual(got, want);
    });
  }

  test("orders/create shows Shopify's total and current total for #1026's shape", async () => {
    const { order: o } = await admin("/orders/7101");
    const p = await renderPayload({ db: s.db, orgId: s.orgId, topic: "orders/create", shopDomain: "fee.myshopify.com", metafieldNamespaces: [], at: new Date() }, { id: o.legacyId }) as Row;
    assert.deepEqual([p.total_price, p.current_total_price, p.total_tax, p.total_outstanding], ["1509.90", "809.95", "0.00", "0.00"]);
  });

  test("Admin GraphQL totalPriceSet, currentTotalPriceSet and totalTaxSet are Shopify's for #1026's shape", async () => {
    const { order: o } = await admin("/orders/7101");
    const res = await s.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "x-shopify-access-token": ADMIN_TOKEN, "content-type": "application/json" },
      body: JSON.stringify({ query: "query($id: ID!) { order(id: $id) { totalPriceSet { shopMoney { amount } } currentTotalPriceSet { shopMoney { amount } } totalTaxSet { shopMoney { amount } } } }", variables: { id: `gid://shopify/Order/${o.legacyId}` } }),
    });
    const { data } = await res.json() as { data: { order: Record<string, { shopMoney: { amount: string } }> } };
    assert.deepEqual(["totalPriceSet", "currentTotalPriceSet", "totalTaxSet"].map((k) => Number(data.order[k].shopMoney.amount)), [1509.9, 809.95, 0]);
  });

  test("every money invariant holds", async () => {
    assert.deepEqual((await s.t_pool_rows_raw(INVARIANTS)).rows, []);
  });
});
