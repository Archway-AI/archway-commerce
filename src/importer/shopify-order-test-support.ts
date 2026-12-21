// Shopify bulk-export orders for the tests of what Admin GraphQL and the order webhook show of an imported order. Each order is written from
// the figures a test states, as Shopify's Admin GraphQL bulk export carries them, so a test's hand figures come from Shopify's rules and its
// own input, never from the code under test. One currency: shop money is the presentment figure.
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { shops } from "../db/schema.ts";
import { renderPayload } from "../events/shopify/render.ts";
import "../events/shopify/orders.ts";
import { API_VERSION } from "../http/api-version.ts";
import { appApi } from "./api.ts";
import { readInputs } from "./files.ts";
import { runImport } from "./run.ts";
import { ADMIN_TOKEN, type OrderWorld } from "../orders/test-support.ts";

type Json = Record<string, any>;

const CURRENCY = "USD";
const money = (amount: string) => ({ shopMoney: { amount, currencyCode: CURRENCY }, presentmentMoney: { amount, currencyCode: CURRENCY } });

/** One line: `unit` a unit as Shopify lists it (with the tax inside on a tax-included order), its tax and its own discount. */
export type LineIn = { unit: string; quantity: number; tax: string; discount?: string };
/** One refund: the lines it gave back (Shopify's RefundLineItem subtotal and tax), the shipping it gave back, and what it paid. */
export type RefundIn = {
  amount: string; lines?: { line: number; quantity: number; subtotal: string; tax: string; restock?: "RETURN" | "CANCEL" | "NO_RESTOCK" }[]; shipping?: { subtotal: string; tax: string };
};
export type OrderIn = {
  taxesIncluded: boolean; lines: LineIn[];
  /**
   * The shipping line: its price before discounts, after them (default the same; null leaves discountedPriceSet out of the file), what its
   * discountAllocations give (none by default), and its tax.
   */
  shippingLine: { price: string; discounted?: string | null; allocated?: string; tax: string };
  totalShipping: string; totalDiscounts: string; totalTax: string; total: string; subtotal?: string; refunds?: RefundIn[];
  /** Every unit shipped in one fulfillment. */
  fulfilled?: boolean;
};

/** One order as Shopify's bulk export (JSONL) lists it: the order, then its lines, shipping line, sale and refunds, each naming its parent. */
export function shopifyOrder(n: number, f: OrderIn): Json[] {
  const id = `gid://shopify/Order/${n}`;
  const refunded = (f.refunds ?? []).reduce((sum, r) => sum + Number(r.amount), 0).toFixed(2);
  const lineId = (i: number) => `gid://shopify/LineItem/${n}${i}`;
  return [
    { id, name: `#${n}`, email: `buyer${n}@example.com`, processedAt: "2025-10-04T16:20:00Z", createdAt: "2025-10-04T16:20:00Z", currencyCode: CURRENCY,
      presentmentCurrencyCode: CURRENCY, taxesIncluded: f.taxesIncluded, displayFinancialStatus: Number(refunded) > 0 ? "PARTIALLY_REFUNDED" : "PAID",
      displayFulfillmentStatus: f.fulfilled ? "FULFILLED" : "UNFULFILLED", tags: [], totalPriceSet: money(f.total), ...(f.subtotal === undefined ? {} : { subtotalPriceSet: money(f.subtotal) }),
      totalShippingPriceSet: money(f.totalShipping), totalTaxSet: money(f.totalTax), totalDiscountsSet: money(f.totalDiscounts), totalRefundedSet: money(refunded),
      taxLines: Number(f.totalTax) > 0 ? [{ title: "Tax", rate: 0.2, priceSet: money(f.totalTax) }] : [] },
    ...f.lines.map((l, i) => ({
      id: lineId(i), __parentId: id, title: `Item ${i}`, name: `Item ${i}`, sku: `SKU-${n}-${i}`, quantity: l.quantity, requiresShipping: true, isGiftCard: false,
      originalUnitPriceSet: money(l.unit), discountAllocations: l.discount ? [{ allocatedAmountSet: money(l.discount) }] : [],
      taxLines: Number(l.tax) > 0 ? [{ title: "Tax", rate: 0.2, priceSet: money(l.tax) }] : [],
    })),
    { id: `gid://shopify/ShippingLine/${n}`, __parentId: id, title: "Standard", originalPriceSet: money(f.shippingLine.price),
      ...(f.shippingLine.discounted === null ? {} : { discountedPriceSet: money(f.shippingLine.discounted ?? f.shippingLine.price) }),
      ...(f.shippingLine.allocated ? { discountAllocations: [{ allocatedAmountSet: money(f.shippingLine.allocated) }] } : {}), taxLines: Number(f.shippingLine.tax) > 0 ? [{ title: "Tax", rate: 0.2, priceSet: money(f.shippingLine.tax) }] : [] },
    ...(f.fulfilled ? [{ id: `gid://shopify/Fulfillment/${n}`, __parentId: id, status: "SUCCESS", createdAt: "2025-10-05T10:00:00Z", trackingInfo: [],
      fulfillmentLineItems: { nodes: f.lines.map((l, i) => ({ lineItem: { id: lineId(i) }, quantity: l.quantity })) } }] : []),
    { id: `gid://shopify/OrderTransaction/${n}0`, __parentId: id, kind: "SALE", status: "SUCCESS", gateway: "manual", amountSet: money(f.total), processedAt: "2025-10-04T16:20:00Z" },
    ...(f.refunds ?? []).map((r, k) => ({
      id: `gid://shopify/Refund/${n}${k}`, __parentId: id, createdAt: `2025-10-${String(10 + k).padStart(2, "0")}T12:00:00Z`, note: `refund ${k}`, totalRefundedSet: money(r.amount),
      refundLineItems: { nodes: (r.lines ?? []).map((rl) => ({ lineItem: { id: lineId(rl.line) }, quantity: rl.quantity, restockType: rl.restock ?? "NO_RESTOCK", subtotalSet: money(rl.subtotal), totalTaxSet: money(rl.tax) })) },
      refundShippingLines: { nodes: r.shipping ? [{ subtotalAmountSet: money(r.shipping.subtotal), taxAmountSet: money(r.shipping.tax) }] : [] },
    })),
  ];
}

/** Imports the records (Shopify's bulk JSONL) into the world's shop, in the shop's currency, and fails on any import error. */
export async function importShopify(w: OrderWorld, records: Json[]) {
  await w.db.update(shops).set({ currency: CURRENCY, country: "US" }).where(eq(shops.orgId, w.shop.orgId));
  const bulk = records.map((r) => JSON.stringify(r)).join("\n");
  const { drafts } = readInputs({ bulk: ["bulk.jsonl"] }, CURRENCY, () => bulk);
  assert.deepEqual(drafts.errors, []);
  const report = await runImport(drafts, { api: appApi(w.app, w.shop.orgId, ADMIN_TOKEN), dryRun: false, by: "imported-test", record: false });
  assert.equal(report.errors.length, 0, JSON.stringify(report.errors).slice(0, 2000));
}

/** Imports Shopify's orders CSV export into the world's shop, in the shop's currency, and fails on any import error. */
export async function importOrdersCsv(w: OrderWorld, csv: string) {
  await w.db.update(shops).set({ currency: CURRENCY, country: "US" }).where(eq(shops.orgId, w.shop.orgId));
  const { drafts } = readInputs({ orders: ["orders.csv"] }, CURRENCY, () => csv);
  assert.deepEqual(drafts.errors, []);
  const report = await runImport(drafts, { api: appApi(w.app, w.shop.orgId, ADMIN_TOKEN), dryRun: false, by: "imported-test", record: false });
  assert.equal(report.errors.length, 0, JSON.stringify(report.errors).slice(0, 2000));
}

/** An Admin GraphQL request with the shop's admin token: its data, after asserting it had no errors. */
export async function adminGraphql(w: OrderWorld, query: string, variables: Json = {}): Promise<Json> {
  const res = await w.app.request(`/admin/api/${API_VERSION}/graphql.json`, {
    method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query, variables }),
  });
  const body = (await res.json()) as Json;
  assert.equal(body.errors, undefined, JSON.stringify(body.errors));
  return body.data;
}

/** The imported order's legacy id and its Admin GraphQL id. */
export async function importedOrder(w: OrderWorld, name: string) {
  const [o] = (await w.t.pool.query("select legacy_id::text as legacy from base.cm__orders where org_id = $1 and display_name = $2", [w.shop.orgId, name])).rows;
  assert.ok(o, `${name} imported`);
  return { legacy: String(o.legacy), gid: `gid://shopify/Order/${o.legacy}` };
}

/** The order's orders/updated webhook body. */
export async function webhookOf(w: OrderWorld, legacy: string): Promise<Json> {
  return await renderPayload({ db: w.t.db as Db, orgId: w.shop.orgId, topic: "orders/updated", shopDomain: "test.myshopify.com", metafieldNamespaces: [], at: new Date() }, { id: legacy }) as Json;
}
