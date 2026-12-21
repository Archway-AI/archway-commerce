// A retained return fee is named by the refund that kept it, never by a coincidence of numbers (Codex IS1REV1 P2-1). Each order below is a Shopify
// bulk order with two units, shipping, tax and one RETURN refund that paid less than it named. The grid puts the fee equal to the items' tax, the
// shipping's tax, and both together, with taxes included and added on top, in a two-decimal currency and in JPY. Shopify's figures for each: the
// total is what was charged plus the fee, the tax is the tax charged, and nothing is outstanding.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mockShop, ADMIN_TOKEN } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import "../events/shopify/register.ts";
import { renderPayload } from "../events/shopify/render.ts";
import { appApi } from "./api.ts";
import { readInputs } from "./files.ts";
import { runImport } from "./run.ts";

type Row = Record<string, unknown>;
/** One order, in minor units: two units at `unit` each, `itemTax` over both, `shipping` with `shippingTax`, and one unit returned keeping `fee`. */
type Shape = { id: number; what: string; currency: "CAD" | "JPY"; included: boolean; unit: number; itemTax: number; shipping: number; shippingTax: number; fee: number };

const grid: Shape[] = [
  { id: 7201, what: "taxes included, fee == items' tax + shipping's tax (IS1REV1 P2-1)", currency: "CAD", included: true, unit: 12000, itemTax: 4000, shipping: 1200, shippingTax: 200, fee: 4200 },
  { id: 7202, what: "taxes included, fee == items' tax", currency: "CAD", included: true, unit: 12000, itemTax: 4000, shipping: 1200, shippingTax: 200, fee: 4000 },
  { id: 7203, what: "taxes included, fee == shipping's tax", currency: "CAD", included: true, unit: 12000, itemTax: 4000, shipping: 1200, shippingTax: 200, fee: 200 },
  { id: 7204, what: "taxes included, no shipping, fee == the whole tax", currency: "CAD", included: true, unit: 12000, itemTax: 4000, shipping: 0, shippingTax: 0, fee: 4000 },
  { id: 7205, what: "taxes included, untaxed items, fee == shipping's tax == the whole tax", currency: "CAD", included: true, unit: 10000, itemTax: 0, shipping: 1200, shippingTax: 200, fee: 200 },
  { id: 7206, what: "taxes included, a fee equal to no tax", currency: "CAD", included: true, unit: 12000, itemTax: 4000, shipping: 1200, shippingTax: 200, fee: 3000 },
  { id: 7207, what: "tax added, fee == items' tax", currency: "CAD", included: false, unit: 10000, itemTax: 2000, shipping: 1000, shippingTax: 100, fee: 2000 },
  { id: 7208, what: "tax added, fee == shipping's tax", currency: "CAD", included: false, unit: 10000, itemTax: 2000, shipping: 1000, shippingTax: 100, fee: 100 },
  { id: 7209, what: "tax added, fee == items' tax + shipping's tax", currency: "CAD", included: false, unit: 10000, itemTax: 2000, shipping: 1000, shippingTax: 100, fee: 2100 },
  { id: 7210, what: "JPY, taxes included, fee == the whole tax", currency: "JPY", included: true, unit: 1200, itemTax: 400, shipping: 550, shippingTax: 50, fee: 450 },
  { id: 7211, what: "JPY, taxes included, fee == items' tax", currency: "JPY", included: true, unit: 1200, itemTax: 400, shipping: 550, shippingTax: 50, fee: 400 },
  { id: 7212, what: "JPY, tax added, fee == the whole tax", currency: "JPY", included: false, unit: 1000, itemTax: 200, shipping: 500, shippingTax: 50, fee: 250 },
];

const decimals = (c: Shape["currency"]) => c === "JPY" ? 0 : 2;
const major = (minor: number, c: Shape["currency"]) => (minor / 10 ** decimals(c)).toFixed(decimals(c));

/** Shopify's figures for a shape: charged is what the sale captured; the total holds the fee on top. */
function figures(s: Shape) {
  const tax = s.itemTax + s.shippingTax;
  const charged = 2 * s.unit + s.shipping + (s.included ? 0 : tax);
  const named = s.unit + (s.included ? 0 : s.itemTax / 2); // the returned unit, with its tax when the tax is added on top
  return { charged, tax, total: charged + s.fee, paidBack: named - s.fee };
}

function rows(s: Shape): Row[] {
  const money = (minor: number) => ({ shopMoney: { amount: major(minor, s.currency), currencyCode: s.currency } });
  const vat = (minor: number) => [{ title: "VAT", rate: 0.2, priceSet: money(minor) }];
  const f = figures(s);
  const lineId = s.id * 10 + 3;
  return [{
    id: `gid://shopify/Order/${s.id}`, name: `#${s.id}`, email: `grid${s.id}@example.com`, processedAt: "2026-10-01T10:00:00Z", currencyCode: s.currency,
    displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: s.included, totalDiscountsSet: money(0), totalPriceSet: money(f.total), totalTaxSet: money(f.tax),
    totalOutstandingSet: money(0), totalShippingPriceSet: money(s.shipping), taxLines: vat(f.tax),
    ...(s.shipping ? { shippingLine: { title: "Standard", originalPriceSet: money(s.shipping), taxLines: s.shippingTax ? vat(s.shippingTax) : [] } } : {}),
    transactions: [{ id: `gid://shopify/OrderTransaction/${s.id * 10 + 1}`, kind: "SALE", status: "SUCCESS", gateway: "bogus", amountSet: money(f.charged) }],
    refunds: [{ id: `gid://shopify/Refund/${s.id * 10 + 2}`, createdAt: "2026-10-03T10:00:00Z", totalRefundedSet: money(f.paidBack), refundLineItems: { nodes: [
      { lineItem: { id: `gid://shopify/LineItem/${lineId}` }, quantity: 1, restockType: "RETURN", subtotalSet: money(s.unit), totalTaxSet: money(s.itemTax / 2) },
    ] } }],
  }, {
    id: `gid://shopify/LineItem/${lineId}`, __parentId: `gid://shopify/Order/${s.id}`, title: `Board ${s.id}`, quantity: 2, originalUnitPriceSet: money(s.unit),
    requiresShipping: true, ...(s.itemTax ? { taxLines: vat(s.itemTax) } : {}),
  }];
}

let shop: MockShop;
before(async () => {
  shop = await mockShop("rfgrid");
  const { rows: [{ currency }] } = await shop.t_pool_rows_raw("select currency from base.cm__shops limit 1");
  const text = grid.flatMap(rows).map((r) => JSON.stringify(r)).join("\n");
  const { drafts } = readInputs({ bulk: ["orders.jsonl"] }, String(currency), () => text);
  assert.deepEqual(drafts.errors, []);
  const report = await runImport(drafts, { api: appApi(shop.app, shop.orgId, ADMIN_TOKEN), dryRun: false, by: "test", record: false });
  assert.deepEqual(report.errors, []);
});
after(async () => { await shop.dropAll(); });

describe("a retained return fee is the refund's, whatever the tax adds up to", () => {
  for (const s of grid) {
    test(`#${s.id}: ${s.what}`, async () => {
      const f = figures(s);
      const res = await shop.app.request(`/admin/v1/orgs/${shop.orgId}/orders/${s.id}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
      assert.equal(res.status, 200);
      const { order: o } = await res.json() as { order: { legacyId: string; amountOwedMinor: string; totals: Record<string, string> } };
      const { rows: [stored] } = await shop.t_pool_rows_raw(
        `select total_minor::text as total, (shopify_history->>'retainedReturnFeesMinor') as fee from base.cm__orders where display_name = '#${s.id}'`);
      const p = await renderPayload({ db: shop.db, orgId: shop.orgId, topic: "orders/create", shopDomain: "grid.myshopify.com", metafieldNamespaces: [], at: new Date() },
        { id: o.legacyId }) as Row;
      assert.deepEqual({
        placed: Number(stored.total), fee: Number(stored.fee ?? 0), total: Number(o.totals.totalMinor), tax: Number(o.totals.taxMinor),
        owed: Number(o.amountOwedMinor), webhookTotal: Number(p.total_price), webhookOutstanding: Number(p.total_outstanding),
      }, {
        placed: f.charged, fee: s.fee, total: f.total, tax: f.tax, owed: 0, webhookTotal: Number(major(f.total, s.currency)), webhookOutstanding: 0,
      });
    });
  }
});
