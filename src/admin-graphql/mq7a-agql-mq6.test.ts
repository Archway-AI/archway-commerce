// Admin GraphQL exposes both market and shop amounts and the order risk level. Every mutation requires a governance request.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { isObjectType } from "graphql";
import type { AdminGraphqlCtx } from "./context.ts";
import { orderNode } from "./queries.ts";
import { adminMutationResolvers, loadAdminGraphqlSchema } from "./schema.ts";

const here = new URL(".", import.meta.url).pathname;
const schema = loadAdminGraphqlSchema();
const fieldsOf = (name: string) => {
  const t = schema.getType(name);
  return isObjectType(t) ? Object.keys(t.getFields()) : [];
};

type OrderRow = Parameters<typeof orderNode>[1];
const order = (over: Partial<Record<string, unknown>>) => ({
  id: "00000000-0000-4000-8000-000000000001", legacyId: 1001n, number: 1001, name: "#1001", email: null, phone: null, note: null, tags: [],
  currency: "CAD", financialStatus: "paid", fulfillmentStatus: "unfulfilled", status: "open", cancelledAt: null, cancelReason: null,
  createdAt: new Date("2026-12-01T00:00:00Z"), placedAt: new Date("2026-12-01T00:00:00Z"), updatedAt: new Date("2026-12-01T00:00:00Z"),
  attributes: [], shippingAddress: null, billingAddress: null, customerId: null,
  subtotalMinor: 6000n, discountMinor: 0n, shippingMinor: 500n, taxMinor: 0n, totalMinor: 6500n, refundedMinor: 1300n,
  shopCurrency: null, exchangeRate: "1", shopSubtotalMinor: null, shopDiscountMinor: null, shopShippingMinor: null, shopTaxMinor: null, shopTotalMinor: null,
  riskLevel: null, ...over,
}) as unknown as OrderRow;
const ctx = { canReadPii: false, orgId: "org" } as unknown as AdminGraphqlCtx;
type Bag = { shopMoney: { amount: string; currencyCode: string }; presentmentMoney: { amount: string; currencyCode: string } };

describe("Admin GraphQL reads market orders and writes only through governance", () => {
  test("the Order type carries Shopify's presentmentCurrencyCode and riskLevel", () => {
    for (const f of ["currencyCode", "presentmentCurrencyCode", "riskLevel", "totalPriceSet", "totalRefundedSet"]) assert.ok(fieldsOf("Order").includes(f), f);
  });

  test("a market order: shop money in the shop's currency from the stored columns, presentment money in the market's", () => {
    // Sold in EUR; the shop's currency is CAD. db/0283 stored the order again in CAD.
    const o = orderNode(ctx, order({
      currency: "EUR", shopCurrency: "CAD", exchangeRate: "0.68",
      shopSubtotalMinor: 8824n, shopDiscountMinor: 0n, shopShippingMinor: 735n, shopTaxMinor: 0n, shopTotalMinor: 9559n, riskLevel: "HIGH",
    })) as Record<string, unknown>;
    assert.equal(o.currencyCode, "CAD");
    assert.equal(o.presentmentCurrencyCode, "EUR");
    assert.equal(o.riskLevel, "HIGH");
    const total = o.totalPriceSet as Bag;
    assert.deepEqual([total.shopMoney.amount, total.shopMoney.currencyCode, total.presentmentMoney.amount, total.presentmentMoney.currencyCode], ["95.59", "CAD", "65.0", "EUR"]);
    assert.deepEqual([(o.subtotalPriceSet as Bag).shopMoney.amount, (o.totalShippingPriceSet as Bag).shopMoney.amount], ["88.24", "7.35"]);
  });

  test("an order in the shop's currency has the two the same, and LOW risk before any assessment", () => {
    const o = orderNode(ctx, order({})) as Record<string, unknown>;
    assert.equal(o.currencyCode, "CAD");
    assert.equal(o.presentmentCurrencyCode, "CAD");
    assert.equal(o.riskLevel, "LOW");
    const total = o.totalPriceSet as Bag;
    assert.deepEqual(total.shopMoney, total.presentmentMoney);
  });

  test("every Mutation field has a resolver, and nothing in Admin GraphQL writes the database except through governance", () => {
    assert.deepEqual(fieldsOf("Mutation").filter((f) => !(f in adminMutationResolvers)), [], "a schema mutation with no resolver");
    const sources = readdirSync(here).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.endsWith("-test-support.ts"));
    const direct: string[] = [];
    for (const f of sources) {
      const text = readFileSync(here + f, "utf8");
      for (const [i, line] of text.split("\n").entries()) {
        if (/\b(db|tx)\s*\.\s*(insert|update|delete)\s*\(/.test(line) || /\b(insert\s+into|update\s+base\.|delete\s+from)\b/i.test(line)) direct.push(`${f}:${i + 1}`);
      }
    }
    assert.deepEqual(direct, [], "Admin GraphQL changes the database only by governed(), through runGoverned or the governed REST webhook routes");
    const mutations = readFileSync(here + "mutations.ts", "utf8") + readFileSync(here + "apps.ts", "utf8") + readFileSync(here + "webhooks-rest.ts", "utf8");
    assert.ok(/governed\(/.test(mutations));
  });
});
