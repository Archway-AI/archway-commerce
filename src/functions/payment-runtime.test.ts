import assert from "node:assert/strict";
import { after, test } from "node:test";
import { priceCart, type PriceContext } from "../cart/pricing.ts";
import { CHECKOUT_PAYMENT_METHODS, type CheckoutPaymentMethod } from "../checkout/payment-methods.ts";
import { gid } from "../format.ts";
import { mailingAddress } from "../orders/address.ts";
import { applyDiscountFunctions, applyPaymentCustomizations, type ApplyPaymentCustomizationsParams, type EnabledDiscountFunction } from "./apply.ts";
import { shutdownFunctionHost } from "./host.ts";
import { validateInputQuery } from "./input.ts";
import { validatePaymentMethodsTransformOutput } from "./output.ts";
import { PAYMENT_CUSTOMIZATION_TARGET, PAYMENT_METHODS_TRANSFORM_TARGET } from "./targets.ts";
import { staticOutputWasm } from "./test-support.ts";

after(shutdownFunctionHost);

const [card, paypal, venmo] = CHECKOUT_PAYMENT_METHODS;
const methods: CheckoutPaymentMethod[] = [
  card, { ...paypal, placements: ["ACCELERATED_CHECKOUT", "PAYMENT_METHOD"] }, venmo,
];
const rename = { paymentMethodRename: { paymentMethodId: card.id, name: "Pay by card" } };
const hide = { paymentMethodHide: { paymentMethodId: venmo.id } };
const move = { paymentMethodMove: { paymentMethodId: paypal.id, index: 0 } };
const hidePlacement = (placement: string) => ({ paymentMethodHide: { paymentMethodId: paypal.id, placements: [placement] } });

function guest(id: string, operations: unknown[] = [], appLegacyId = "42"): EnabledDiscountFunction {
  return {
    id: "function-" + appLegacyId, title: "Methods", handle: "methods", target: PAYMENT_METHODS_TRANSFORM_TARGET, exportName: "_start",
    inputQuery: "query { paymentMethods { id name placements } }",
    wasmBytes: Buffer.from(staticOutputWasm(JSON.stringify({ operations }))),
    discountClasses: [], combinesWith: { product: false, order: false, shipping: false },
    configuration: { merchantSetting: "unrelated" },
    paymentCustomization: {
      id, appId: "app-" + appLegacyId, appLegacyId, installationId: "installation-" + appLegacyId, canReadCustomers: false,
      metafields: [
        { namespace: "app--" + appLegacyId, key: "active", type: "boolean", value: "true" },
        { namespace: "app--" + appLegacyId + "--pay", key: "settings", type: "json", value: JSON.stringify({ id }) },
      ],
    },
  };
}

function checkout(functions: EnabledDiscountFunction[]): ApplyPaymentCustomizationsParams {
  const id = "00000000-0000-4000-8000-000000000001";
  const now = new Date("2026-10-01T16:00:00Z");
  const priceContext: PriceContext = {
    now, destination: { country: "US" },
    shipping: { zones: [{ id: "us", countries: ["US"], rates: [{ id: "standard", name: "Standard", kind: "flat", amountMinor: 200n }] }] },
    tax: { mode: "stripe", stripe: { amountMinor: 45n } },
    automatic: [
      { id: "promo", method: "automatic", kind: "percentage", class: "product", basisPoints: 1000, combinesWith: { order: true } },
      { id: "cart", method: "automatic", kind: "fixed_amount", class: "order", amountMinor: 100n, currency: "USD", combinesWith: { product: true } },
    ],
  };
  const address = { city: "Madison", zip: "53703", countryCode: "US", phone: "5550100" };
  return {
    orgId: "test", priceContext, functions, methods, presentmentCurrencyRate: "1.25",
    cart: { id: "test", currency: "USD", token: "test-cart", attributes: [], buyerEmail: "shopper@example.test", discountCodes: [],
      buyerPhone: "5550100", billingAddress: mailingAddress(address), deliveryAddress: address },
    verifiedCustomer: {
      id: "buyer", legacyId: 17n, email: "buyer@example.test", firstName: "Ada", lastName: "Example",
      phone: "5550101", acceptsMarketing: false, tags: ["VIP"], numberOfOrders: 3, createdAt: now, updatedAt: now,
    },
    entries: [{
      line: { id, variantId: id, quantity: 2, position: 0, attributes: [], discountable: true, sellingPlanId: null },
      variant: {
        id, legacyId: "1", productId: id, title: "Variant", sku: null, priceMinor: "500",
        compareAtMinor: null, currency: "USD", inventoryTracked: false, inventoryPolicy: "deny", status: "active",
        product: { id: gid("Product", 1), legacyId: "1", title: "Tee", handle: "tee", vendor: "Test", productType: "Shirt" },
        taxable: true, requiresShipping: true, weightGrams: 100, isGiftCard: false, discountable: true, collectionIds: [], scheduled: [],
      },
    }],
    pricing: priceCart([{ id, unitMinor: 500n, quantity: 2, requiresShipping: true }], [], "USD", priceContext),
  };
}

test("each registration of one Wasm function sees its own metafields, offered placements and checkout prices", async () => {
  const fn = guest("first", [hide, rename, move, hidePlacement("ACCELERATED_CHECKOUT")]);
  fn.inputQuery = `query {
    cart {
      cost { subtotalAmount { amount } totalTaxAmount { amount } totalAmount { amount currencyCode } }
      lines { cost { subtotalAmount { amount } totalAmount { amount } } }
    }
    paymentCustomization {
      enabled: metafield(key: "active") { jsonValue }
      options: metafield(namespace: "$app:pay", key: "settings") { type jsonValue }
      other: metafield(namespace: "app--44", key: "active") { value }
      absent: metafield(key: "missing") { jsonValue }
    }
    paymentMethods { id name placements }
    presentmentCurrencyRate
    shop { localTime { date } }
  }`;
  const second = { ...fn, paymentCustomization: guest("second").paymentCustomization };
  const draft = { ...fn, paymentCustomization: undefined };
  const params = checkout([fn, draft, second]);
  assert.deepEqual(validateInputQuery(fn.inputQuery, fn.target), { valid: true });
  assert.equal(validateInputQuery(fn.inputQuery, PAYMENT_CUSTOMIZATION_TARGET).valid, false);
  assert.equal(validateInputQuery("query { enteredDiscountCodes { code } }", fn.target).valid, false);
  assert.equal(validateInputQuery("query { cartTransform { metafield(key: \"settings\") { value } } }", fn.target).valid, false);
  assert.deepEqual((await applyDiscountFunctions({ ...params, basePricing: params.pricing, discounts: [], priceLines: [] })).runs, []);
  const result = await applyPaymentCustomizations(params);
  assert.deepEqual(result.runs.map(r => [r.functionId, r.paymentCustomizationId]), [[fn.id, "first"], [fn.id, "second"]]);
  for (const run of result.runs) {
    assert.equal(run.status, "success", run.errorMessage ?? undefined);
    assert.ok(run.fuelUsed > 0n);
    assert.deepEqual(run.inputJson, {
      cart: {
        cost: { subtotalAmount: { amount: "9.00" }, totalTaxAmount: { amount: "0.45" }, totalAmount: { amount: "10.45", currencyCode: "USD" } },
        lines: [{ cost: { subtotalAmount: { amount: "10.00" }, totalAmount: { amount: "9.00" } } }],
      },
      paymentCustomization: {
        enabled: { jsonValue: true }, options: { type: "json", jsonValue: { id: run.paymentCustomizationId } }, other: null, absent: null,
      },
      paymentMethods: methods.map(({ id, name, placements }) => ({ id, name, placements: placements ?? ["PAYMENT_METHOD"] })),
      presentmentCurrencyRate: "1.25", shop: { localTime: { date: "2026-10-01" } },
    });
  }
  assert.deepEqual(result.methods, [{ ...paypal, placements: ["PAYMENT_METHOD"] }, { ...card, name: "Pay by card" }]);
  assert.deepEqual(await applyPaymentCustomizations(checkout([draft])), { methods: null, runs: [] });
});

test("customer grants are isolated by installation and narrowing also hides guest contact and addresses", async () => {
  const allowed = guest("allowed");
  allowed.paymentCustomization!.canReadCustomers = true;
  allowed.inputQuery = `query {
    cart { person: buyerIdentity { ...buyer } billingAddress { zip phone } deliveryGroups { deliveryAddress { city phone } } }
  }
  fragment buyer on BuyerIdentity { email phone isAuthenticated customer { id numberOfOrders hasAnyTag(tags: ["vip"]) } }`;
  const other = { ...guest("other", [], "44"), inputQuery: allowed.inputQuery };
  const params = checkout([allowed, other]);
  const { runs } = await applyPaymentCustomizations(params);
  for (const run of runs) assert.equal(run.status, "success", run.errorMessage ?? undefined);
  assert.deepEqual(runs[0].inputJson, { cart: {
    person: { email: "buyer@example.test", phone: "5550101", isAuthenticated: true, customer: {
      id: gid("Customer", 17), numberOfOrders: 3, hasAnyTag: true,
    } },
    billingAddress: { zip: "53703", phone: "5550100" }, deliveryGroups: [{ deliveryAddress: { city: "Madison", phone: "5550100" } }],
  } });
  const redacted = { cart: { person: null, billingAddress: null, deliveryGroups: [{ deliveryAddress: null }] } };
  assert.deepEqual(runs[1].inputJson, redacted);
  allowed.paymentCustomization!.canReadCustomers = false;
  assert.deepEqual((await applyPaymentCustomizations(params)).runs[0].inputJson, redacted);
  const guestRuns = (await applyPaymentCustomizations({ ...params, verifiedCustomer: null })).runs;
  for (const run of guestRuns) assert.deepEqual(run.inputJson, redacted);
});

test("invalid outputs, bad queries and Wasm errors isolate every registration and preserve later changes", async () => {
  const invalid = guest("invalid", [hide, { paymentTermsSet: {} }]);
  const badQuery = { ...guest("bad-query"), inputQuery: "query { discount { discountClasses } }" };
  const broken = { ...guest("broken"), exportName: "missing" };
  const malformed = guest("malformed", [{ paymentMethodRename: { paymentMethodId: card.id, name: "bad\0name" } }]);
  const ok = guest("working", [rename]);
  const result = await applyPaymentCustomizations(checkout([invalid, badQuery, broken, malformed, ok]));
  assert.deepEqual(result.runs.map((r) => [r.paymentCustomizationId, r.errorCode]), [
    ["invalid", "INVALID_OUTPUT"], ["bad-query", "INPUT_QUERY_ERROR"], ["broken", "MISSING_EXPORT"], ["malformed", "INVALID_OUTPUT"], ["working", null],
  ]);
  assert.equal(result.runs[3].outputJson, null);
  assert.deepEqual(result.methods, [{ ...card, name: "Pay by card" }, methods[1], venmo]);
});

test("hides compose across placements, and hiding every method preserves valid moves and names", async () => {
  const first = guest("first", [hidePlacement("PAYMENT_METHOD"), rename]);
  const second = guest("second", [hidePlacement("ACCELERATED_CHECKOUT"), move]);
  const all = guest("all", [hide, { paymentMethodHide: { paymentMethodId: card.id, placements: null } }]);
  assert.deepEqual((await applyPaymentCustomizations(checkout([first]))).methods,
    [{ ...card, name: "Pay by card" }, { ...paypal, placements: ["ACCELERATED_CHECKOUT"] }, venmo]);
  assert.deepEqual((await applyPaymentCustomizations(checkout([first, second]))).methods, [{ ...card, name: "Pay by card" }, venmo]);
  assert.deepEqual((await applyPaymentCustomizations(checkout([first, second, all]))).methods, [methods[1], { ...card, name: "Pay by card" }, venmo]);
});

test("invalid merchant labels cannot poison the saved checkout JSON", async () => {
  for (const name of ["broken\0label", "broken\ud800label"]) {
    const bad = { ...guest("merchant", [{ rename: { paymentMethodId: card.id, name } }]),
      target: PAYMENT_CUSTOMIZATION_TARGET, paymentCustomization: undefined, inputQuery: "query { paymentMethods { id } }",
    } as const;
    const result = await applyPaymentCustomizations(checkout([bad]));
    assert.equal(result.runs[0].errorCode, "INVALID_OUTPUT");
    assert.deepEqual(result.methods, methods);
  }
});

test("merchant customization keeps its existing configuration and combines with an app-owned registration", async () => {
  const merchant: EnabledDiscountFunction = {
    ...guest("merchant", [{ hide: { paymentMethodId: venmo.id } }]), id: "merchant", target: PAYMENT_CUSTOMIZATION_TARGET,
    paymentCustomization: undefined, inputQuery: 'query { paymentCustomization { metafield(key: "settings") { jsonValue } } }',
  };
  const result = await applyPaymentCustomizations(checkout([merchant, guest("app", [rename, move])]));
  assert.deepEqual(result.runs.map((r) => [r.status, r.paymentCustomizationId]), [["success", undefined], ["success", "app"]]);
  assert.deepEqual(result.runs[0].inputJson, { paymentCustomization: { metafield: { jsonValue: merchant.configuration } } });
  assert.deepEqual(result.methods, [methods[1], { ...card, name: "Pay by card" }]);
});

test("current outputs reject short verbs, malformed references, unknown operations and unsupported obligations", () => {
  const ids = new Set(methods.map((m) => m.id));
  const paymentMethodId = card.id;
  for (const operation of [
    { hide: { paymentMethodId } }, { paymentMethodHide: { paymentMethodId: "not-offered" } }, { ...hide, ...move },
    { ...hide, paymentMethodMove: null }, { paymentMethodHide: { paymentMethodId, placements: "PAYMENT_METHOD" } },
    hidePlacement("ELSEWHERE"), { paymentMethodMove: { paymentMethodId, index: -1 } }, { paymentMethodMove: { paymentMethodId, index: 0.5 } },
    { paymentMethodMove: { paymentMethodId, index: 2147483648 } }, { paymentMethodRename: { paymentMethodId, name: " " } },
    { paymentMethodRename: { paymentMethodId, name: "bad\0name" } }, { paymentMethodRename: { paymentMethodId, name: "x".repeat(256) } },
    { paymentMethodRename: { paymentMethodId, name: "Pay", index: 0 } }, { orderReviewAdd: {} }, { paymentTermsSet: {} },
  ]) {
    const result = validatePaymentMethodsTransformOutput(JSON.stringify({ operations: [rename, operation] }), ids);
    assert.equal(result.ok, false, JSON.stringify(operation));
  }
});
