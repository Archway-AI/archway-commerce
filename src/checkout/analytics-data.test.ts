// The server's half of the Shopify-shaped `data.checkout` (analytics-data.ts). Every amount is a MoneyV2 with its currency, a line says
// what it finally cost and which discount took what, and the order names its customer and whether this is their first order. All data is made up.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkoutAnalytics, orderAnalytics } from "./analytics-data.ts";
import type { LegacyIds, OrderForAnalytics } from "./analytics-data.ts";
import type { Created } from "./start.ts";

const legacy: LegacyIds = new Map([
  ["var-1", { variant: "4001", product: "3001", handle: "linen-tee", productType: "Shirts", vendor: "Example Mill", image: "https://cdn.example.test/tee.png" }],
  ["var-2", { variant: "4002", product: "3002", handle: "wool-cap", productType: "", vendor: "", image: null }],
]);

const created = {
  kind: "created", orgId: "org-1", cartId: "cart-1", checkoutId: "chk-1", currency: "USD", buyerEmail: null,
  subtotalMinor: 5000n, discountMinor: 500n, shippingMinor: 599n, totalMinor: 5099n, discountCodes: ["SAVE5"], shipping: true,
  attributes: [{ key: "gift_note", value: "yes" }, { key: "_accepts_marketing", value: "true" }, { key: "_shipping_phone", value: "+15555550100" }],
  deliveryAddress: { countryCode: "US", provinceCode: "IL", address1: "1 Example St", city: "Springfield", zip: "62701", firstName: "Test", lastName: "Shopper", phone: "+15555550100" },
  lines: [
    { lineId: "line-1", variantId: "var-1", productId: "prod-1", productTitle: "Linen Tee", variantTitle: "M", sku: "TEE-M", quantity: 2, unitMinor: "2000", discountMinor: "500", requiresShipping: true,
      attributes: [{ key: "Engraving", value: "A" }], allocations: [{ code: "SAVE5", discountCodeId: "dc-1", kind: "fixed_amount", percentOff: null, amountMinor: "500" }] },
    { lineId: "line-2", variantId: "var-2", productId: "prod-2", productTitle: "Wool Cap", variantTitle: "One size", sku: null, quantity: 1, unitMinor: "1000", discountMinor: "0", requiresShipping: true, attributes: [], allocations: [] },
  ],
} as unknown as Created;

const usd = (amount: number) => ({ amount, currencyCode: "USD" });

describe("checkoutAnalytics", () => {
  const data = checkoutAnalytics(created, legacy);

  test("every amount names its currency", () => {
    assert.deepEqual([data.subtotalPrice, data.shippingLine.price, data.totalTax, data.totalPrice, data.discountsAmount], [usd(50), usd(5.99), usd(0), usd(50.99), usd(5)]);
    assert.deepEqual(data.lineItems.map((l) => [l.variant.price, l.finalLinePrice]), [[usd(20), usd(35)], [usd(10), usd(10)]]);
  });

  test("lines carry their id, what each discount took, their properties, the variant's image and the product's url, type and vendor", () => {
    const [tee, cap] = data.lineItems;
    assert.equal(tee.id, "line-1");
    assert.deepEqual(tee.properties, [{ key: "Engraving", value: "A" }]);
    assert.deepEqual(tee.discountAllocations, [{ amount: usd(5), discountApplication: { title: "SAVE5", type: "DISCOUNT_CODE", allocationMethod: "ACROSS", targetSelection: "ALL", targetType: "LINE_ITEM", value: { amount: 5, currencyCode: "USD" } } }]);
    assert.deepEqual(tee.variant.image, { src: "https://cdn.example.test/tee.png" });
    assert.deepEqual(tee.variant.product, { id: "3001", title: "Linen Tee", url: "/products/linen-tee", type: "Shirts", vendor: "Example Mill" });
    assert.equal(cap.variant.image, null);
    assert.deepEqual(cap.discountAllocations, []);
  });

  test("checkout attributes are the shopper's own: the hidden marketing choice and page phone stay out", () => {
    assert.deepEqual(data.attributes, [{ key: "gift_note", value: "yes" }]);
  });

  test("the delivery address is there for the page to gate on consent; there is no order yet", () => {
    assert.equal(data.shippingAddress?.address1, "1 Example St");
    assert.equal(data.order, undefined);
  });
});

describe("orderAnalytics", () => {
  const order: OrderForAnalytics = {
    legacyId: 1000000000042n, checkoutId: "chk-1", currency: "USD", subtotalMinor: 5000n, discountMinor: 500n, shippingMinor: 1299n, taxMinor: 349n, totalMinor: 6148n,
    phone: "+15555550100", attributes: [{ key: "gift_note", value: "yes" }],
    shippingAddress: { name: "Test Shopper", firstName: "Test", lastName: "Shopper", company: null, address1: "1 Example St", address2: null, city: "Springfield", province: "Illinois", provinceCode: "IL", zip: "62701", country: "United States", countryCode: "US", phone: null },
    billingAddress: null,
    lines: [
      { id: "ol-1", variantId: "var-1", productId: "prod-1", productTitle: "Linen Tee", variantTitle: "M", sku: "TEE-M", quantity: 2, unitPriceMinor: 2000n, discountMinor: 500n, attributes: [] },
      { id: "ol-2", variantId: null, productId: null, productTitle: "Custom", variantTitle: "", sku: null, quantity: 1, unitPriceMinor: 1000n, discountMinor: 0n, attributes: [{ key: "Size", value: "L" }] },
    ],
    discounts: [{ code: "SAVE5", kind: "fixed_amount", percentOff: null, amountMinor: 500n }],
  };

  test("names the order and its customer, with whether this is their first order", () => {
    const data = orderAnalytics(order, legacy, { legacyId: 7001n, isFirstOrder: true });
    assert.deepEqual(data.order, { id: "1000000000042", customer: { id: "7001", isFirstOrder: true } });
    assert.equal(orderAnalytics(order, legacy, null).order?.customer, null);
  });

  test("every amount names its currency, and lines say what they finally cost", () => {
    const data = orderAnalytics(order, legacy, null);
    assert.deepEqual([data.subtotalPrice, data.shippingLine.price, data.totalTax, data.totalPrice, data.discountsAmount], [usd(50), usd(12.99), usd(3.49), usd(61.48), usd(5)]);
    assert.deepEqual(data.lineItems.map((l) => l.finalLinePrice), [usd(35), usd(10)]);
    assert.equal(data.lineItems[0].discountAllocations[0].amount.amount, 5);
    assert.deepEqual(data.lineItems[1].properties, [{ key: "Size", value: "L" }]);
    assert.deepEqual(data.attributes, [{ key: "gift_note", value: "yes" }]);
  });

  test("addresses and phone are there for the page to gate on marketing consent", () => {
    const data = orderAnalytics(order, legacy, null);
    assert.equal(data.shippingAddress?.zip, "62701");
    assert.equal(data.billingAddress, null);
    assert.equal(data.phone, "+15555550100");
  });
});
