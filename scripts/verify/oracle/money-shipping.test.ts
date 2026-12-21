// The oracle's money part compares Shopify's totalShippingPriceSet with the engine's own (dev-store order #1009). On a
// taxesIncluded order Shopify's shipping prices hold their tax (ShippingLine.originalPriceSet: "If the parent order.taxesIncluded field is true,
// then this price includes taxes"), so #1009's 12.00 shipping is 10.00 net and 2.00 VAT. The engine stores the net and the tax apart
// (shipping_minor 1000, shipping_tax_minor 200), which stays as it is; what it shows as the order's total shipping must be Shopify's 12.00, and
// the comparison reads that, not the stored net. A tax-excluded order's shipping is the same either way.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { mockShop, ADMIN_TOKEN } from "../../../src/content/test-support.ts";
import type { MockShop } from "../../../src/content/test-support.ts";
import "../../../src/events/shopify/register.ts";
import { renderPayload } from "../../../src/events/shopify/render.ts";
import { appApi } from "../../../src/importer/api.ts";
import { readInputs } from "../../../src/importer/files.ts";
import { runImport } from "../../../src/importer/run.ts";
import { loadExport } from "./model.ts";
import { runPart } from "./part.ts";

type Row = Record<string, unknown>;
const money = (amount: string) => ({ shopMoney: { amount, currencyCode: "CUR" } });
const vat = (amount: string, rate = 0.2) => [{ title: "VAT", rate, priceSet: money(amount) }];
const sale = (id: number, amount: string) => ({ id: `gid://shopify/OrderTransaction/${id}`, kind: "SALE", status: "SUCCESS", gateway: "bogus", amountSet: money(amount) });
const rows: Row[] = [
  // #1009's structure: two items and the shipping, 20% VAT inside every price.
  { id: "gid://shopify/Order/8101", name: "#8101", email: "vat@example.com", processedAt: "2026-10-01T10:00:00Z", currencyCode: "CUR", taxesIncluded: true,
    displayFinancialStatus: "PAID", totalPriceSet: money("36.00"), currentTotalPriceSet: money("36.00"), totalTaxSet: money("6.00"), totalDiscountsSet: money("0.00"),
    totalShippingPriceSet: money("12.00"), totalRefundedSet: money("0.00"), netPaymentSet: money("36.00"), taxLines: vat("6.00"),
    shippingLine: { title: "Standard", originalPriceSet: money("12.00"), discountedPriceSet: money("12.00"), taxLines: vat("2.00") }, transactions: [sale(81011, "36.00")] },
  { id: "gid://shopify/LineItem/81012", __parentId: "gid://shopify/Order/8101", title: "Wax", quantity: 2, originalUnitPriceSet: money("12.00"), requiresShipping: true, taxLines: vat("4.00") },
  // A tax-excluded order: 10% tax on top of the item and the shipping.
  { id: "gid://shopify/Order/8102", name: "#8102", email: "excl@example.com", processedAt: "2026-10-01T10:00:00Z", currencyCode: "CUR", taxesIncluded: false,
    displayFinancialStatus: "PAID", totalPriceSet: money("66.00"), currentTotalPriceSet: money("66.00"), totalTaxSet: money("6.00"), totalDiscountsSet: money("0.00"),
    totalShippingPriceSet: money("10.00"), totalRefundedSet: money("0.00"), netPaymentSet: money("66.00"), taxLines: vat("6.00", 0.1),
    shippingLine: { title: "Standard", originalPriceSet: money("10.00"), discountedPriceSet: money("10.00"), taxLines: vat("1.00", 0.1) }, transactions: [sale(81021, "66.00")] },
  { id: "gid://shopify/LineItem/81022", __parentId: "gid://shopify/Order/8102", title: "Board", quantity: 1, originalUnitPriceSet: money("50.00"), requiresShipping: true, taxLines: vat("5.00", 0.1) },
];

let s: MockShop;
let currency: string;
const gql = async (query: string, variables: Record<string, unknown> = {}) => {
  const res = await s.app.request("/admin/api/2026-10/graphql.json", {
    method: "POST", headers: { "x-shopify-access-token": ADMIN_TOKEN, "content-type": "application/json" }, body: JSON.stringify({ query, variables }),
  });
  return await res.json() as { data: Row; errors?: unknown };
};
/** The engine as the oracle reaches it (scripts/verify/oracle/part.ts engineAt), over the in-process app. */
const engine = () => ({
  admin: async (method: string, path: string, body?: unknown) => {
    const res = await s.app.request(`/admin/v1/orgs/${s.orgId}${path}`, { method, headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => null) };
  },
  adminGraphql: gql,
  storefront: async () => ({}),
});
const stored = async (number: number) => (await s.t_pool_rows_raw("select shipping_minor, shipping_tax_minor, tax_minor, total_minor from base.cm__orders where number = $1", [number])).rows[0];
const legacy = async (number: number) => String((await s.t_pool_rows_raw("select legacy_id from base.cm__orders where number = $1", [number])).rows[0].legacy_id);

before(async () => {
  s = await mockShop("shipincl");
  currency = String((await s.t_pool_rows_raw("select currency from base.cm__shops limit 1")).rows[0].currency);
  const text = rows.map((r) => JSON.stringify(r).replaceAll("CUR", currency)).join("\n");
  const { drafts } = readInputs({ bulk: ["orders.jsonl"] }, currency, () => text);
  assert.deepEqual(drafts.errors, []);
  const report = await runImport(drafts, { api: appApi(s.app, s.orgId, ADMIN_TOKEN), dryRun: false, by: "test", record: false });
  assert.deepEqual(report.errors, []);
});
after(async () => { await s.dropAll(); });

describe("tax-included shipping: the engine keeps net and tax apart, shows Shopify's gross, and the oracle compares the shown figure", () => {
  test("the stored figures do not change: #1009's shape keeps 10.00 shipping and 2.00 shipping tax; the tax-excluded order keeps its 10.00", async () => {
    assert.deepEqual(await stored(8101), { shipping_minor: "1000", shipping_tax_minor: "200", tax_minor: "600", total_minor: "3600" });
    assert.deepEqual(await stored(8102), { shipping_minor: "1000", shipping_tax_minor: "100", tax_minor: "600", total_minor: "6600" });
  });

  test("Admin GraphQL totalShippingPriceSet and REST total_shipping_price_set show Shopify's figures: 12.00 with its tax, and 10.00", async () => {
    const shown: number[] = [];
    for (const n of [8101, 8102]) {
      const { data } = await gql(`query($id: ID!) { order(id: $id) { totalShippingPriceSet { shopMoney { amount } } } }`, { id: `gid://shopify/Order/${await legacy(n)}` });
      shown.push(Number(((data.order as Row).totalShippingPriceSet as { shopMoney: { amount: string } }).shopMoney.amount));
      const rest = await renderPayload({ db: s.db, orgId: s.orgId, topic: "orders/create", shopDomain: "x.myshopify.com", metafieldNamespaces: [], at: new Date() }, { id: await legacy(n) }) as Row;
      shown.push(Number((rest.total_shipping_price_set as { shop_money: { amount: string } }).shop_money.amount));
    }
    assert.deepEqual(shown, [12, 12, 10, 10]); // GraphQL, REST; #1009's shape, then the tax-excluded order
  });

  test("the oracle's money part finds no difference on either order", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oracle-shipping-"));
    writeFileSync(join(dir, "bulk.jsonl"), rows.map((r) => JSON.stringify(r).replaceAll("CUR", currency)).join("\n"));
    const result = await runPart("money", loadExport(dir), engine(), "UTC");
    assert.equal(result.compared, 2);
    assert.deepEqual(result.differences, []);
  });

  test("a shipping one minor unit off in the order read or in Admin GraphQL is a difference the oracle reports, on either order", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oracle-shipping-"));
    writeFileSync(join(dir, "bulk.jsonl"), rows.map((r) => JSON.stringify(r).replaceAll("CUR", currency)).join("\n"));
    const off = (surface: "order read" | "graphql", by: number) => {
      const e = engine();
      return {
        ...e,
        admin: async (method: string, path: string, body?: unknown) => {
          const r = await e.admin(method, path, body);
          if (surface === "order read" && r.json?.order?.totals) r.json.order.totals.shippingMinor = String(Number(r.json.order.totals.shippingMinor) + by);
          return r;
        },
        adminGraphql: async (query: string, variables?: Record<string, unknown>) => {
          const r = await e.adminGraphql(query, variables) as { data: { order?: { totalShippingPriceSet?: { shopMoney: { amount: string } } } } };
          const set = r.data?.order?.totalShippingPriceSet;
          if (surface === "graphql" && set) set.shopMoney.amount = ((Math.round(Number(set.shopMoney.amount) * 100) + by) / 100).toFixed(2);
          return r;
        },
      };
    };
    const found: string[] = [];
    for (const surface of ["order read", "graphql"] as const) {
      for (const by of [1, -1]) {
        const { differences } = await runPart("money", loadExport(dir), off(surface, by), "UTC");
        found.push(`${surface} ${by > 0 ? "+1" : "-1"}: ${differences.map((d) => `${d.key} ${d.field} ${d.difference}`).sort().join(", ")}`);
      }
    }
    assert.deepEqual(found, [
      "order read +1: #8101 shipping_net 1, #8102 shipping_net 1",
      "order read -1: #8101 shipping_net -1, #8102 shipping_net -1",
      "graphql +1: #8101 shipping 1, #8102 shipping 1",
      "graphql -1: #8101 shipping -1, #8102 shipping -1",
    ]);
  });
});
