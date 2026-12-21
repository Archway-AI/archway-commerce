// Admin GraphQL's subtotalPriceSet and currentSubtotalPriceSet of an order imported from a Shopify bulk export are Shopify's: the line items after
// discounts, before shipping, and on a taxesIncluded order with the tax inside them, as Shopify's are and as the order webhook's subtotal_price is.
// Hand figures, from Shopify's rules: #9002 is 2 x 26.88 with 8.96 VAT inside, so 53.76 (the units net of their tax are 44.80). #9007 is 2 x 30.00
// with a 6.00 discount, VAT inside: 54.00. #9003 adds 5.00 tax on top of 2 x 25.00: 50.00. #1001 is the oracle's synthetic tax-added order,
// 55.50 of lines less the 8.33 SPRING15 discount: 47.17 (scripts/verify/oracle/synthetic.ts works it). One currency here, so shop money is the
// presentment figure.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { shops } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { renderPayload } from "../events/shopify/render.ts";
import "../events/shopify/orders.ts";
import { API_VERSION } from "../http/api-version.ts";
import { appApi } from "../importer/api.ts";
import { readInputs } from "../importer/files.ts";
import { runImport } from "../importer/run.ts";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { synthesize } from "../../scripts/verify/oracle/synthetic.ts";

type Json = Record<string, any>;

describe("Admin GraphQL subtotal of an imported Shopify order", () => {
  let w: OrderWorld;
  before(async () => {
    w = await orderWorld("agql_imp_subtotal");
    const x = synthesize();
    const currency = String((x.shop as Json).currencyCode);
    await w.db.update(shops).set({ currency, country: "US" }).where(eq(shops.orgId, w.shop.orgId));
    const money = (amount: string) => ({ shopMoney: { amount, currencyCode: currency }, presentmentMoney: { amount, currencyCode: currency } });
    const synth = x.bulk as Json[];
    const of = (name: string) => { const o = synth.find((r) => r.name === name)!; return [o, ...synth.filter((r) => r.__parentId === o.id)]; };
    const [o1002, ...kids] = of("#1002");
    const lineOf = kids.find((r) => String(r.id).includes("/LineItem/"))!;
    const shipOf = kids.find((r) => String(r.id).includes("/ShippingLine/"))!;
    const saleOf = kids.find((r) => String(r.id).includes("/OrderTransaction/"))!;
    /** An order shaped as #1002 (one line of 2 units, VAT inside, shipping with VAT inside), with its own figures. */
    const like = (n: number, f: { unit: string; lineTax: string; ship: string; shipTax: string; total: string; tax: string; subtotal: string; discount?: string }) => {
      const id = `gid://shopify/Order/${n}`;
      return [
        { ...o1002, id, name: `#${n}`, totalPriceSet: money(f.total), subtotalPriceSet: money(f.subtotal), totalShippingPriceSet: money(f.ship), totalTaxSet: money(f.tax),
          totalDiscountsSet: money(f.discount ?? "0.00"), taxLines: [{ ...o1002.taxLines?.[0], title: "VAT", rate: 0.2, priceSet: money(f.tax) }] },
        { ...lineOf, id: `gid://shopify/LineItem/${n}0`, __parentId: id, originalUnitPriceSet: money(f.unit), taxLines: [{ ...lineOf.taxLines[0], priceSet: money(f.lineTax) }],
          ...(f.discount ? { discountAllocations: [{ allocatedAmountSet: money(f.discount) }] } : {}) },
        { ...shipOf, id: `gid://shopify/ShippingLine/${n}`, __parentId: id, originalPriceSet: money(f.ship), discountedPriceSet: money(f.ship),
          taxLines: [{ ...shipOf.taxLines[0], priceSet: money(f.shipTax) }] },
        { ...saleOf, id: `gid://shopify/OrderTransaction/${n}0`, __parentId: id, amountSet: money(f.total), authorizationCode: `AUTH${n}`, paymentId: `c${n}.1`, receiptJson: undefined },
      ];
    };
    const bulk = [
      ...of("#1001"),
      ...like(9002, { unit: "26.88", lineTax: "8.96", ship: "13.44", shipTax: "2.24", total: "67.20", tax: "11.20", subtotal: "53.76" }),
      ...like(9007, { unit: "30.00", lineTax: "9.00", ship: "6.00", shipTax: "1.00", total: "60.00", tax: "10.00", subtotal: "54.00", discount: "6.00" }),
      ...like(9003, { unit: "25.00", lineTax: "5.00", ship: "6.00", shipTax: "0.00", total: "61.00", tax: "5.00", subtotal: "50.00" })
        .map((r, i) => (i === 0 ? { ...r, taxesIncluded: false } : i === 2 ? { ...r, taxLines: [] } : r)),
    ].map((r) => JSON.stringify(r)).join("\n");
    const { drafts } = readInputs({ bulk: ["bulk.jsonl"] }, currency, () => bulk);
    assert.deepEqual(drafts.errors, []);
    const report = await runImport(drafts, { api: appApi(w.app, w.shop.orgId, ADMIN_TOKEN), dryRun: false, by: "agql-subtotal", record: false });
    assert.equal(report.errors.length, 0, JSON.stringify(report.errors).slice(0, 2000));
  });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  /** The subtotals Admin GraphQL and the orders/updated webhook show, as [presentment, shop] amounts. */
  const shown = async (name: string) => {
    const [o] = (await w.t.pool.query("select legacy_id::text as legacy from base.cm__orders where org_id = $1 and display_name = $2", [w.shop.orgId, name])).rows;
    assert.ok(o, `${name} imported`);
    const set = "{ shopMoney { amount } presentmentMoney { amount } }";
    const res = await w.app.request(`/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN },
      body: JSON.stringify({ query: `query($id: ID!) { order(id: $id) { subtotalPriceSet ${set} currentSubtotalPriceSet ${set} } }`, variables: { id: `gid://shopify/Order/${o.legacy}` } }),
    });
    const g = ((await res.json()) as Json).data.order;
    const hook = await renderPayload({ db: w.t.db as Db, orgId: w.shop.orgId, topic: "orders/updated", shopDomain: "test.myshopify.com", metafieldNamespaces: [], at: new Date() }, { id: o.legacy }) as Json;
    const gset = (s: Json) => [Number(s.presentmentMoney.amount).toFixed(2), Number(s.shopMoney.amount).toFixed(2)];
    const hset = (s: Json) => [s.presentment_money.amount, s.shop_money.amount];
    return {
      graphql: { subtotal: gset(g.subtotalPriceSet), current: gset(g.currentSubtotalPriceSet) },
      hook: { subtotal: hset(hook.subtotal_price_set), current: hset(hook.current_subtotal_price_set) },
    };
  };
  const expectSubtotal = async (name: string, amount: string) => {
    const s = await shown(name);
    assert.deepEqual(s.graphql, { subtotal: [amount, amount], current: [amount, amount] }, `${name} on Admin GraphQL`);
    assert.deepEqual(s.hook, { subtotal: [amount, amount], current: [amount, amount] }, `${name} on the orders/updated webhook`);
  };

  test("tax-included, VAT inside the units: 53.76, not the 44.80 the units are worth without it", () => expectSubtotal("#9002", "53.76"));
  test("tax-included with a discount: 54.00, the units with their VAT less the discount", () => expectSubtotal("#9007", "54.00"));
  test("tax-added: 50.00, without the tax", () => expectSubtotal("#9003", "50.00"));
  test("tax-added with a discount code (synthetic #1001): 47.17, after the discount", () => expectSubtotal("#1001", "47.17"));
});
