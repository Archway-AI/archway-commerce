import assert from "node:assert/strict";
import { after, test } from "node:test";
import { priceCart, type PriceDiscount } from "../cart/pricing.ts";
import { gid } from "../format.ts";
import { applyCartTransforms, applyDiscountFunctions, type ApplyDiscountFunctionsParams, type EnabledDiscountFunction } from "./apply.ts";
import { shutdownFunctionHost } from "./host.ts";
import { validateInputQuery } from "./input.ts";
import { validateCartTransformOutput } from "./output.ts";
import { CART_TRANSFORM_TARGET } from "./targets.ts";
import { staticOutputWasm } from "./test-support.ts";

after(shutdownFunctionHost);

const first = "00000000-0000-4000-8000-000000000001";
const second = "00000000-0000-4000-8000-000000000002";
const a = gid("CartLine", first) + "?cart=test-cart";
const b = gid("CartLine", second);
const variant = gid("ProductVariant", 101);
const price = (amount: string | number) => ({ adjustment: { fixedPricePerUnit: { amount } } });
const image = { url: "https://cdn.shopifycdn.net/s/files/1/test.jpg" };
const component = { merchandiseId: variant, quantity: 1 };
const merge = {
  cartLines: [{ cartLineId: a, quantity: 1 }, { cartLineId: b, quantity: 1 }],
  parentVariantId: gid("ProductVariant", 123),
  attributes: [{ key: "gift", value: "yes" }], price: { percentageDecrease: { value: "12.345" } },
};

function guest(id: string, operations: unknown[], blockOnFailure = false): EnabledDiscountFunction {
  return {
    id, handle: id, title: id, target: CART_TRANSFORM_TARGET, exportName: "_start",
    inputQuery: "query { cart { lines { id } } }",
    wasmBytes: Buffer.from(staticOutputWasm(JSON.stringify({ operations }))),
    discountClasses: [], combinesWith: { product: false, order: false, shipping: false }, configuration: null,
    cartTransform: {
      id, appId: id, appLegacyId: "41", installationId: id, canReadCustomers: false, blockOnFailure,
      metafields: [
        { namespace: "app--41", key: "enabled", type: "boolean", value: "true" },
        { namespace: "app--41--bundle", key: "settings", type: "json", value: '{"quantity":2}' },
        { namespace: "custom", key: "message", type: "single_line_text_field", value: "Ship together" },
      ],
    },
  };
}

function cart(functions: EnabledDiscountFunction[], plan = false): ApplyDiscountFunctionsParams {
  const entries = [first, second].map((id, index) => ({
    plan: plan && index === 0 ? { plan: { legacyId: 17n, category: "SUBSCRIPTION" as const, name: "Weekly", description: null } } : null,
    line: {
      id, variantId: id, quantity: index === 0 ? 2 : 1, position: index, attributes: [], discountable: true,
      sellingPlanId: plan && index === 0 ? "weekly" : null,
    },
    variant: {
      id, legacyId: String(index + 1), productId: id, title: "Variant", sku: null, priceMinor: "500",
      compareAtMinor: null, currency: "USD", inventoryTracked: false, inventoryPolicy: "deny" as const, status: "active" as const,
      product: { id: gid("Product", index + 1), legacyId: String(index + 1), title: "Shirt", handle: "shirt", vendor: "Store", productType: "Tee" },
      taxable: true, requiresShipping: true, weightGrams: 250, isGiftCard: false, discountable: true, collectionIds: [], scheduled: [],
    },
  }));
  const priceLines = entries.map(({ line }) => ({ id: line.id, quantity: line.quantity, unitMinor: 500n }));
  const discounts: PriceDiscount[] = [{ code: "SAVE", value: { kind: "percentage", basisPoints: 1000 }, minimumMinor: 0n }];
  const priceContext = { now: new Date("2026-10-10T00:00:00Z") };
  return {
    orgId: "test", cart: { id: "test", currency: "USD", token: "test-cart", attributes: [], buyerEmail: "buyer@example.com", discountCodes: ["SAVE"] },
    entries, priceLines, discounts, priceContext, presentmentCurrencyRate: "1.25", functions,
    basePricing: priceCart(priceLines, discounts, "USD", priceContext),
  };
}

test("a Wasm transform reads pre-discount presentment prices and only its own registration's metafields", async () => {
  const fn = guest("app", [{ lineUpdate: { cartLineId: a, price: price("3.995"), image, title: "Pair" } }]);
  fn.inputQuery = `query {
    cart {
      cost { subtotalAmount { amount } totalAmount { amount } }
      lines {
        id quantity cost { amountPerQuantity { amount currencyCode } }
        merchandise { ... on ProductVariant { id requiresShipping weight weightUnit product { isGiftCard } } }
        sellingPlanAllocation { sellingPlan { id } }
      }
    }
    cartTransform {
      enabled: metafield(key:"enabled") { jsonValue }
      options: metafield(namespace:"$app:bundle", key:"settings") { jsonValue }
      message: metafield(namespace:"custom", key:"message") { jsonValue }
      other: metafield(namespace:"app--42", key:"enabled") { value }
    }
    presentmentCurrencyRate
  }`;
  assert.deepEqual(validateInputQuery(fn.inputQuery, CART_TRANSFORM_TARGET), { valid: true });
  assert.equal(validateInputQuery(fn.inputQuery).valid, false);
  assert.equal(validateInputQuery("query { discount { discountClasses } }", CART_TRANSFORM_TARGET).valid, false);
  const params = cart([fn]);
  assert.equal(params.basePricing.totalMinor, 1350n);
  const { operations, runs, blocked } = await applyCartTransforms(params);
  assert.equal(blocked, false);
  assert.equal(runs[0].status, "success", runs[0].errorMessage ?? undefined);
  assert.ok(runs[0].fuelUsed > 0n);
  assert.equal(runs[0].buyerEmail, "buyer@example.com");
  const input = runs[0].inputJson as { cart: { cost: unknown; lines: unknown[] }; cartTransform: unknown; presentmentCurrencyRate: string };
  assert.equal(input.presentmentCurrencyRate, "1.25");
  assert.deepEqual(input.cart.cost, { subtotalAmount: { amount: "15.00" }, totalAmount: { amount: "15.00" } });
  assert.deepEqual(input.cart.lines[0], {
    id: a, quantity: 2, cost: { amountPerQuantity: { amount: "5.00", currencyCode: "USD" } },
    merchandise: { id: gid("ProductVariant", 1), requiresShipping: true, weight: 250, weightUnit: "GRAMS", product: { isGiftCard: false } },
    sellingPlanAllocation: null,
  });
  assert.deepEqual(input.cartTransform, {
    enabled: { jsonValue: true }, options: { jsonValue: { quantity: 2 } }, message: { jsonValue: "Ship together" }, other: null,
  });
  assert.deepEqual(operations, [{ kind: "lineUpdate", lineId: first, unitMinor: 400n, title: "Pair", imageUrl: image.url, functionId: "app", blockOnFailure: false }]);
  assert.deepEqual((await applyDiscountFunctions(params)).runs, []);
});

test("the first expansion defeats a conflicting merge, leaving the other line free for the earliest update", async () => {
  const operations = [
    { linesMerge: merge },
    { lineUpdate: { cartLineId: b, title: "First" } },
    { lineUpdate: { cartLineId: a, title: "Discarded" } },
  ];
  const expand = { cartLineId: a, expandedCartItems: [{ ...component, price: price(0) }, {
    merchandiseId: gid("ProductVariant", 202), quantity: 2, price: price("1.29"), attributes: [{ key: "size", value: "S" }],
  }] };
  const result = await applyCartTransforms(cart([
    guest("first", operations),
    guest("second", [{ lineExpand: expand }, { lineUpdate: { cartLineId: b, title: "Second" } }]),
    guest("third", [{ lineExpand: { ...expand, title: "Ignored" } }]),
  ]));
  assert.deepEqual(result.runs.map((run) => run.status), ["success", "success", "success"]);
  assert.deepEqual(result.operations, [
    { kind: "lineUpdate", functionId: "first", blockOnFailure: false, lineId: second, title: "First" },
    { kind: "lineExpand", functionId: "second", blockOnFailure: false, lineId: first, items: [
      { variantId: "101", quantity: 1, unitMinor: 0n, attributes: [] },
      { variantId: "202", quantity: 2, unitMinor: 129n, attributes: [{ key: "size", value: "S" }] },
    ] },
  ]);
});

test("a failed run loses every operation and only blockOnFailure stops the cart", async () => {
  const update = { lineUpdate: { cartLineId: a, price: price(0) } };
  const invalid = { lineUpdate: { cartLineId: b, price: price("-0.01") } };
  const good = guest("bundle", [{ linesMerge: merge }, update]);
  for (const block of [false, true]) {
    const bad = guest("bad", [update, invalid], block);
    const { blocked, runs, operations } = await applyCartTransforms(cart([bad, good]));
    assert.equal(blocked, block);
    assert.equal(runs[0].errorCode, "INVALID_OUTPUT");
    assert.deepEqual(runs[0].outputJson, { operations: [update, invalid] });
    assert.equal(runs[1].status, "success");
    assert.deepEqual(operations, [{
      kind: "linesMerge", functionId: "bundle", blockOnFailure: false, parentVariantId: "123",
      lines: [{ lineId: first, quantity: 1 }, { lineId: second, quantity: 1 }], percentageDecreaseBps: 1235,
      attributes: merge.attributes,
    }]);
  }
});

test("a selling plan excludes only operations targeting that line and does not fail the app", async () => {
  const fn = guest("plan", [
    { lineUpdate: { cartLineId: a, title: "Ignored" } },
    { lineExpand: { cartLineId: a, expandedCartItems: [component] } },
    { linesMerge: merge },
    { lineUpdate: { cartLineId: b, price: price("0") } },
  ], true);
  fn.inputQuery = "query { cart { lines { sellingPlanAllocation { sellingPlan { id name recurringDeliveries } } } } }";
  const { blocked, operations, runs } = await applyCartTransforms(cart([fn], true));
  assert.equal(blocked, false);
  assert.equal(runs[0].status, "success");
  assert.deepEqual(runs[0].inputJson, { cart: { lines: [
    { sellingPlanAllocation: { sellingPlan: { id: gid("SellingPlan", 17), name: "Weekly", recurringDeliveries: true } } },
    { sellingPlanAllocation: null },
  ] } });
  assert.deepEqual(operations, [{ kind: "lineUpdate", functionId: "plan", blockOnFailure: true, lineId: second, unitMinor: 0n }]);
});

test("unregistered deployments stay idle and a blocking runtime failure does not skip later apps", async () => {
  const draft = guest("draft", [], true);
  delete draft.cartTransform;
  const failed = guest("broken", [], true);
  failed.exportName = "missing";
  const invalidQuery = guest("bad-query", []);
  invalidQuery.inputQuery = "query { discount { discountClasses } }";
  const ok = guest("next", [{ lineUpdate: { cartLineId: b, price: price("2.50") } }]);
  const { blocked, operations, runs } = await applyCartTransforms(cart([draft, failed, invalidQuery, ok]));
  assert.equal(blocked, true);
  assert.deepEqual(runs.map((r) => [r.functionId, r.errorCode]), [
    ["broken", "MISSING_EXPORT"], ["bad-query", "INPUT_QUERY_ERROR"], ["next", null],
  ]);
  assert.deepEqual(operations, [{ kind: "lineUpdate", functionId: "next", blockOnFailure: false, lineId: second, unitMinor: 250n }]);
});

test("invalid references, quantities, partial component prices and untrusted image URLs fail before projection", () => {
  const params = cart([]);
  const scope = {
    functionId: "test", blockOnFailure: false, currency: "USD", shopDomain: "shop.example",
    lines: new Map([[a, params.entries[0].line], [b, params.entries[1].line]]),
  };
  const validate = (operation: unknown) => validateCartTransformOutput(JSON.stringify({ operations: [operation] }), scope);
  const update = { cartLineId: a, title: "Pair" };
  const expand = { cartLineId: a, expandedCartItems: [component] };
  const priced = { ...component, price: price("1") };
  for (const operation of [
    { update }, { lineUpdate: update, lineExpand: expand },
    { lineUpdate: { ...update, cartLineId: gid("CartLine", first) + "?cart=wrong" } },
    { lineUpdate: { ...update, image: { url: "https://cdn.shopifycdn.net.example/fake.jpg" } } },
    { lineUpdate: { ...update, image: { url: "https://shop.example/other/image.png" } } },
    { lineUpdate: { ...update, price: price("99999999999999999") } },
    { linesMerge: { ...merge, cartLines: [{ cartLineId: b, quantity: 2 }] } },
    { linesMerge: { ...merge, cartLines: [merge.cartLines[0], merge.cartLines[0]] } },
    { linesMerge: { ...merge, parentVariantId: gid("Product", 101) } },
    { linesMerge: { ...merge, price: { percentageDecrease: { value: "100.000001" } } } },
    { lineExpand: { ...expand, expandedCartItems: [priced, component] } },
    { lineExpand: { ...expand, expandedCartItems: [priced], price: merge.price } },
    { lineExpand: { ...expand, expandedCartItems: [{ ...component, quantity: 2001 }] } },
    { lineExpand: { ...expand, expandedCartItems: Array(151).fill(component) } },
    { lineExpand: { ...expand, expandedCartItems: [{ ...component, quantity: 2000, price: price("999999999999999") }] } },
  ]) assert.equal(validate(operation).ok, false, JSON.stringify(operation).slice(0, 180));
  assert.equal(validate({ lineUpdate: { ...update, image: { url: "https://shop.example/cdn/image.png" } } }).ok, true);
});
