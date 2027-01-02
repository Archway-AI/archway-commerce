import assert from "node:assert/strict";
import { after, test } from "node:test";
import { priceCart, type PriceContext } from "../cart/pricing.ts";
import { gid } from "../format.ts";
import { mailingAddress } from "../orders/address.ts";
import type { EngineRate } from "../pricing/engine.ts";
import {
  applyDiscountFunctions, deliveryGroupGid, type ApplyDiscountFunctionsParams, type EnabledDiscountFunction,
} from "./apply.ts";
import { shutdownFunctionHost } from "./host.ts";
import { validateInputQuery } from "./input.ts";
import { validateDeliveryOptionsTransformOutput } from "./output.ts";
import { DELIVERY_CUSTOMIZATION_TARGET, DELIVERY_DISCOUNT_TARGET, DELIVERY_OPTIONS_TRANSFORM_TARGET, LINES_DISCOUNT_TARGET } from "./targets.ts";
import { branchWasm, staticOutputWasm } from "./test-support.ts";

after(shutdownFunctionHost);

const hide = (deliveryOptionHandle: string) => ({ deliveryOptionHide: { deliveryOptionHandle } });
const rename = (deliveryOptionHandle: string, title: string) => ({ deliveryOptionRename: { deliveryOptionHandle, title } });
const move = (deliveryOptionHandle: string, index: number) => ({ deliveryOptionMove: { deliveryOptionHandle, index } });
const guest = (...operations: unknown[]) => Buffer.from(staticOutputWasm(JSON.stringify({ operations })));
const ground: EngineRate = { id: "ground", name: "Ground", kind: "flat", amountMinor: 400n, position: 0 };
const air: EngineRate = { id: "air", name: "Carrier Priority", kind: "flat", amountMinor: 1000n, position: 1, carrierName: "Carrier" };
const pickup: EngineRate = { id: "store", name: "Pickup", kind: "pickup", amountMinor: 0n };
const local: EngineRate = { id: "local:city", name: "Local", kind: "flat", amountMinor: 250n };
const zone = { id: "north", countries: ["US"], rates: [ground, air] };
const split = {
  productProfiles: { A: "alpha", B: "beta" },
  zones: [
    { ...zone, profileId: "alpha" },
    { id: "south", countries: ["US"], profileId: "beta", rates: [
      { ...ground, id: "road", amountMinor: 500n }, { ...air, id: "express", amountMinor: 1200n },
    ] },
  ],
};

function delivery(id: string, operations: unknown[] = [], appLegacyId = "42"): EnabledDiscountFunction {
  return {
    id: "function-" + appLegacyId, title: "Delivery", handle: "delivery", target: DELIVERY_OPTIONS_TRANSFORM_TARGET,
    exportName: "_start", inputQuery: "query { cart { deliveryGroups { deliveryOptions { handle } } } }",
    wasmBytes: guest(...operations), discountClasses: [], combinesWith: { product: false, order: false, shipping: false },
    configuration: { merchant: "unrelated" },
    deliveryCustomization: {
      id, appId: "app-" + appLegacyId, appLegacyId, installationId: "installation-" + appLegacyId, canReadCustomers: false,
      metafields: [{ namespace: "app--" + appLegacyId + "--rates", key: "rules", type: "json", value: JSON.stringify({ id }) }],
    },
  };
}

function cart(functions: EnabledDiscountFunction[], overrides: PriceContext = {}): ApplyDiscountFunctionsParams {
  const now = new Date("2026-10-01T16:00:00Z");
  const priceContext: PriceContext = { now, destination: { country: "US" }, shipping: { zones: [zone] }, ...overrides };
  const address = { firstName: "Lee", address1: "Main St", city: "Madison", zip: "53703", countryCode: "US" };
  const entries = ["A", "B"].map((id, position) => ({
    line: { id, variantId: id, quantity: 1, position, attributes: [], discountable: true, sellingPlanId: null },
    variant: {
      id, legacyId: String(position + 1), productId: id, title: "Variant", sku: id, priceMinor: "500", compareAtMinor: null,
      currency: "USD", inventoryTracked: false, inventoryPolicy: "deny" as const, status: "active" as const,
      product: { id: gid("Product", position + 1), legacyId: String(position + 1), title: "Tee", handle: "tee", vendor: "Test", productType: "Shirt" },
      taxable: true, requiresShipping: true, weightGrams: 100, isGiftCard: false, discountable: true,
      collectionIds: id === "A" ? [gid("Collection", 17)] : [], scheduled: [],
    },
  }));
  const priceLines = entries.map(({ line }) => ({ id: line.id, productId: line.id, unitMinor: 500n, quantity: 1, requiresShipping: true }));
  return {
    orgId: "test", functions, entries, priceLines, discounts: [], priceContext, presentmentCurrencyRate: "1.25",
    cart: {
      id: "cart", currency: "USD", token: "test-cart", attributes: [], discountCodes: [],
      buyerEmail: "contact@example.test", buyerPhone: "5550123", billingAddress: mailingAddress(address), deliveryAddress: address,
      cartMetafields: [{ namespace: "app--42", key: "gift", type: "boolean", value: "true" }],
    },
    verifiedCustomer: {
      id: "buyer", legacyId: 17n, email: "account@example.test", firstName: "Ada", lastName: "Example",
      phone: "5550101", acceptsMarketing: false, tags: ["VIP"], numberOfOrders: 3, createdAt: now, updatedAt: now,
    },
    basePricing: priceCart(priceLines, [], "USD", priceContext),
  };
}

test("a real guest can hide local delivery and pickup, move a premium service and rename it without changing the default", async () => {
  const fn = delivery("options");
  fn.inputQuery = `query { cart { deliveryGroups {
    groupType selectedDeliveryOption { handle } deliveryOptions { handle deliveryMethodType cost { amount } }
  } } }`;
  fn.wasmBytes = branchWasm({
    needle: '"deliveryMethodType":"LOCAL"',
    then: { operations: [hide(local.id), hide(pickup.id), move(air.id, 0), rename(air.id, "Overnight")] },
    otherwise: { operations: [] },
  });
  const params = cart([fn], { shipping: { zones: [zone], pickup: [local, pickup] } });
  const { pricing, runs } = await applyDiscountFunctions(params);
  assert.equal(runs[0].status, "success", runs[0].errorMessage ?? undefined);
  assert.ok(runs[0].fuelUsed > 0n);
  assert.deepEqual(runs[0].inputJson, { cart: { deliveryGroups: [{
    groupType: "ONE_TIME_PURCHASE", selectedDeliveryOption: { handle: local.id },
    deliveryOptions: [
      { handle: "ground", deliveryMethodType: "SHIPPING", cost: { amount: "4.00" } },
      { handle: "air", deliveryMethodType: "SHIPPING", cost: { amount: "10.00" } },
      { handle: local.id, deliveryMethodType: "LOCAL", cost: { amount: "2.50" } },
      { handle: pickup.id, deliveryMethodType: "PICK_UP", cost: { amount: "0.00" } },
    ],
  }] } });
  assert.deepEqual(pricing.engine.shipping.options.map(o => [o.id, o.title]), [["air", "Carrier Overnight"], ["ground", "Ground"]]);
  assert.equal(pricing.engine.shipping.selectedId, "ground");
  assert.equal(pricing.engine.shippingMinor, 400n);
  assert.equal(params.basePricing.engine.shipping.options.length, 4);
});

test("split handles operate inside their group and reprice only the remaining choices", async () => {
  const fn = delivery("split", [hide("ground"), rename("air", "Carrier Priority"), move("express", 0), rename("road", "Surface")]);
  fn.inputQuery = `query { cart { deliveryGroups {
    id cartLines { merchandise { ... on ProductVariant { sku
      member: inAnyCollection(ids: ["gid://shopify/Collection/17"])
    } } } selectedDeliveryOption { handle } deliveryOptions { handle }
  } } }`;
  const { pricing, runs } = await applyDiscountFunctions(cart([fn], { shipping: split, deliverySelection: { alpha: "ground", beta: "road" } }));
  assert.deepEqual(runs[0].inputJson, { cart: { deliveryGroups: [
    { id: deliveryGroupGid("test-cart-alpha"), cartLines: [{ merchandise: { sku: "A", member: true } }],
      selectedDeliveryOption: { handle: "ground" }, deliveryOptions: [{ handle: "ground" }, { handle: "air" }] },
    { id: deliveryGroupGid("test-cart-beta"), cartLines: [{ merchandise: { sku: "B", member: false } }],
      selectedDeliveryOption: { handle: "road" }, deliveryOptions: [{ handle: "road" }, { handle: "express" }] },
  ] } });
  assert.deepEqual(pricing.deliveryGroups?.map(g => [g.selectedId, g.options.map(o => o.id)]),
    [["air", ["air"]], ["road", ["express", "road"]]]);
  assert.equal(pricing.engine.shipping.options[0].title, "Carrier Priority + Surface");
  assert.equal(pricing.engine.shippingMinor, 1500n);
  assert.equal(pricing.engine.totalMinor, 2500n);
  assert.deepEqual(split.zones[0].rates.map(r => r.id), ["ground", "air"]);
});

test("selecting whole-order pickup clears the selected split shipment handles presented to functions", async () => {
  const fn = delivery("pickup", []);
  fn.inputQuery = "query { cart { deliveryGroups { selectedDeliveryOption { handle } } } }";
  const { runs } = await applyDiscountFunctions(cart([fn], {
    shipping: { ...split, pickup: [pickup] }, deliverySelection: { shipping: pickup.id, alpha: "air", beta: "road" },
  }));
  assert.deepEqual(runs[0].inputJson, { cart: { deliveryGroups: [
    { selectedDeliveryOption: null }, { selectedDeliveryOption: null }, { selectedDeliveryOption: { handle: pickup.id } },
  ] } });
});

test("a profile pick overrides a lower local delivery rate before discount functions", async () => {
  const fn = delivery("split", []);
  const shipping = { ...split, pickup: [local, pickup] };
  const initial = await applyDiscountFunctions(cart([fn], { shipping }));
  assert.equal(initial.pricing.engine.shipping.selectedId, local.id);
  const chosen = await applyDiscountFunctions(cart([fn], { shipping, deliverySelection: { alpha: "air" } }));
  assert.equal(chosen.pricing.engine.shipping.selectedId, "profiles:air+road");
  assert.equal(chosen.pricing.deliveryGroups?.[0].selectedId, "air");
});

test("a lost profile cannot restore hidden shipping or pickup choices after discount processing", async () => {
  const fn = delivery("split", [hide("road"), hide("express"), hide(local.id)]);
  const discount: EnabledDiscountFunction = {
    ...delivery("other"), id: "discount", target: DELIVERY_DISCOUNT_TARGET, deliveryCustomization: undefined,
    discountClasses: ["SHIPPING"], wasmBytes: guest(),
  };
  const { pricing, runs } = await applyDiscountFunctions(cart([fn, discount], { shipping: { ...split, pickup: [local, pickup] } }));
  assert.deepEqual(runs.map(r => r.status), ["success", "success"]);
  assert.deepEqual(runs[1].inputJson, { cart: { deliveryGroups: [{ deliveryOptions: [{ handle: "store" }] }] } });
  assert.equal(pricing.deliveryGroups, undefined);
  assert.deepEqual(pricing.engine.shipping.options.map(o => o.id), ["store"]);
  assert.equal(pricing.engine.shipping.selectedId, "store");
});

test("a bundle spanning profiles exposes only its combined rate and that handle can be hidden", async () => {
  const shippingParts = new Map([["A", [
    { id: "A", productId: "A", unitMinor: 250n, quantity: 1 },
    { id: "A", productId: "B", unitMinor: 250n, quantity: 1 },
  ]]]);
  const fn = delivery("bundle", [hide("profiles:ground+road")]);
  const { pricing, runs } = await applyDiscountFunctions(cart([fn], { shipping: split, shippingParts }));
  assert.deepEqual(runs[0].inputJson, { cart: { deliveryGroups: [{ deliveryOptions: [{ handle: "profiles:ground+road" }] }] } });
  assert.equal(runs[0].status, "success");
  assert.equal(pricing.engine.shipping.covered, false);
  assert.deepEqual(pricing.engine.shipping.options, []);
  assert.equal(pricing.deliveryGroups, undefined);
});

test("hiding the combined shipment leaves no stale profile groups when only pickup is left", async () => {
  const merchant: EnabledDiscountFunction = {
    ...delivery("merchant"), target: DELIVERY_CUSTOMIZATION_TARGET, deliveryCustomization: undefined,
    wasmBytes: guest({ hide: { deliveryOptionHandle: "profiles:ground+road" } }),
  };
  const { pricing } = await applyDiscountFunctions(cart([merchant], { shipping: { ...split, pickup: [pickup] } }));
  assert.deepEqual(pricing.engine.shipping.options.map(o => o.id), ["store"]);
  assert.equal(pricing.deliveryGroups, undefined);
});

test("an allowed explicit choice survives discounts and a hidden one cannot reappear", async () => {
  const hideGround = delivery("hide", [hide("ground")]);
  const discount: EnabledDiscountFunction = {
    ...delivery("other"), id: "discount", target: DELIVERY_DISCOUNT_TARGET, deliveryCustomization: undefined, discountClasses: ["SHIPPING"],
    wasmBytes: guest({ deliveryDiscountsAdd: { selectionStrategy: "ALL", candidates: [
      { message: "50% off", targets: [{ deliveryOption: { handle: "air" } }], value: { percentage: { value: 50 } } },
    ] } }),
  };
  const selected = { deliverySelection: { shipping: "air" } };
  const chosen = await applyDiscountFunctions(cart([delivery("move", [move("ground", 0)]), discount], selected));
  assert.equal(chosen.pricing.engine.shipping.selectedId, "air");
  assert.equal(chosen.pricing.engine.shippingMinor, 500n);
  const hidden = await applyDiscountFunctions(cart([hideGround, discount], { deliverySelection: { shipping: "ground" } }));
  assert.deepEqual(hidden.pricing.engine.shipping.options.map(o => o.id), ["air"]);
  assert.equal(hidden.pricing.engine.shipping.selectedId, "air");
  assert.equal(hidden.pricing.engine.shippingMinor, 500n);
  assert.equal(hidden.pricing.engine.totalMinor, 1500n);
});

test("app hides can remove all synthetic fallback rates while legacy-only all-hidden behavior remains intact", async () => {
  const fallback = { shipping: { zones: [], fallbackFlatMinor: 300n } };
  const fn = delivery("fallback", [hide("standard")]);
  const legacy: EnabledDiscountFunction = {
    ...delivery("existing"), target: DELIVERY_CUSTOMIZATION_TARGET, deliveryCustomization: undefined,
    wasmBytes: guest({ hide: { deliveryOptionHandle: "standard" } }),
  };
  const items: EnabledDiscountFunction = {
    ...delivery("items"), target: LINES_DISCOUNT_TARGET, deliveryCustomization: undefined,
    discountClasses: ["PRODUCT"], inputQuery: "query { cart { lines { id } } }",
  };
  const app = await applyDiscountFunctions(cart([legacy, fn, items], fallback));
  assert.deepEqual(app.runs.map(r => r.status), ["success", "success", "success"]);
  assert.equal(app.pricing.engine.shipping.covered, false);
  assert.equal(app.pricing.engine.shipping.selectedId, null);
  assert.deepEqual(app.pricing.engine.shipping.options, []);
  assert.equal((await applyDiscountFunctions(cart([legacy], fallback))).pricing.engine.shipping.selectedId, "standard");
});

test("registration settings, scoped cart metafields, contact and address grants stay isolated across cached queries", async () => {
  const fn = delivery("allowed");
  fn.deliveryCustomization!.canReadCustomers = true;
  fn.inputQuery = `query {
    cart { gift: metafield(key: "gift") { jsonValue } buyer: buyerIdentity { ...person }
      billingAddress { firstName } deliveryGroups { deliveryAddress { address1 zip } } }
    deliveryCustomization { config: metafield(namespace: "$app:rates", key: "rules") { jsonValue } }
    localization { language { isoCode } country { isoCode } }
  }
  fragment person on BuyerIdentity { email phone customer { numberOfOrders hasAnyTag(tags: ["vip"]) } }`;
  fn.wasmBytes = branchWasm({ needle: "Main St", then: { operations: [rename("ground", "Nearby")] }, otherwise: { operations: [] } });
  const second = { ...fn, deliveryCustomization: { ...fn.deliveryCustomization!, id: "second", metafields: [] } };
  const other = { ...delivery("other", [], "43"), inputQuery: fn.inputQuery, wasmBytes: fn.wasmBytes };
  const params = { ...cart([fn, second, other]), country: "CA", language: "FR" };
  const result = await applyDiscountFunctions(params);
  assert.deepEqual(result.runs.map(r => [r.functionId, r.deliveryCustomizationId]),
    [[fn.id, "allowed"], [fn.id, "second"], [other.id, "other"]]);
  assert.equal(result.pricing.engine.shipping.options[0].title, "Nearby");
  const locale = { language: { isoCode: "FR" }, country: { isoCode: "CA" } };
  assert.deepEqual(result.runs[0].inputJson, {
    cart: {
      gift: { jsonValue: true }, buyer: { email: "contact@example.test", phone: "5550123", customer: { numberOfOrders: 3, hasAnyTag: true } },
      billingAddress: { firstName: "Lee" }, deliveryGroups: [{ deliveryAddress: { address1: "Main St", zip: "53703" } }],
    },
    deliveryCustomization: { config: { jsonValue: { id: "allowed" } } }, localization: locale,
  });
  assert.deepEqual((result.runs[1].inputJson as { deliveryCustomization: unknown }).deliveryCustomization, { config: null });
  const withheld = { gift: null, buyer: null, billingAddress: null, deliveryGroups: [{ deliveryAddress: null }] };
  assert.deepEqual(result.runs[2].inputJson, { cart: withheld, deliveryCustomization: { config: { jsonValue: { id: "other" } } }, localization: locale });
  fn.deliveryCustomization!.canReadCustomers = false;
  for (const verifiedCustomer of [params.verifiedCustomer, null]) {
    const narrowed = await applyDiscountFunctions({ ...params, functions: [fn], verifiedCustomer });
    assert.deepEqual((narrowed.runs[0].inputJson as { cart: unknown }).cart, { ...withheld, gift: { jsonValue: true } });
    assert.equal(narrowed.pricing.engine.shipping.options[0].title, "Ground");
  }
});

test("failures discard every operation in a registration and never skip successful siblings", async () => {
  const draft = { ...delivery("draft"), deliveryCustomization: undefined };
  const invalid = delivery("invalid", [hide("ground"), rename("unknown", "not offered")]);
  const broken = { ...delivery("broken"), exportName: "missing" };
  const good = delivery("good", [rename("ground", "Road")]);
  const { pricing, runs } = await applyDiscountFunctions(cart([draft, invalid, broken, good]));
  assert.deepEqual(runs.map(r => [r.deliveryCustomizationId, r.errorCode]),
    [["invalid", "INVALID_OUTPUT"], ["broken", "MISSING_EXPORT"], ["good", null]]);
  assert.deepEqual(pricing.engine.shipping.options.map(o => o.title), ["Road", "Carrier Priority"]);
});

test("only current delivery operations and supported query roots are accepted", () => {
  const offered = new Set(["ground"]);
  for (const operation of [
    { hide: { deliveryOptionHandle: "ground" } }, { paymentMethodHide: { paymentMethodId: "ground" } },
    { ...hide("ground"), ...move("ground", 0) }, { ...hide("ground"), deliveryOptionMove: null },
    { deliveryOptionHide: { deliveryOptionHandle: "ground", placements: [] } },
    move("ground", -1), move("ground", 0.5), move("ground", 2147483648), rename("ground", " "), rename("ground", "bad\0name"),
    rename("ground", "x".repeat(256)), hide("missing"),
  ]) assert.equal(validateDeliveryOptionsTransformOutput(JSON.stringify({ operations: [operation] }), offered).ok, false, JSON.stringify(operation));
  const query = "query { cart { deliveryGroups { groupType cartLines { id } } } deliveryCustomization { metafield(key: \"rules\") { jsonValue } } }";
  assert.deepEqual(validateInputQuery(query, DELIVERY_OPTIONS_TRANSFORM_TARGET), { valid: true });
  assert.equal(validateInputQuery(query, DELIVERY_CUSTOMIZATION_TARGET).valid, false);
  assert.equal(validateInputQuery("query { paymentMethods { id } }", DELIVERY_OPTIONS_TRANSFORM_TARGET).valid, false);
});
