import assert from "node:assert/strict";
import { after, test } from "node:test";
import { priceCart, type PriceContext } from "../cart/pricing.ts";
import { gid } from "../format.ts";
import { mailingAddress } from "../orders/address.ts";
import {
  applyCartValidations, applyDiscountFunctions, applyPaymentCustomizations,
  type ApplyCartValidationsParams, type CartValidationError, type EnabledDiscountFunction,
} from "./apply.ts";
import { shutdownFunctionHost } from "./host.ts";
import { validateInputQuery } from "./input.ts";
import { validateCartValidationOutput } from "./output.ts";
import { PAYMENT_METHODS_TRANSFORM_TARGET, VALIDATION_TARGET } from "./targets.ts";
import { branchWasm, staticOutputWasm } from "./test-support.ts";

after(shutdownFunctionHost);

const addressError = { message: "Indiquez une adresse de livraison.", target: "$.cart.deliveryGroups[0].deliveryAddress.address1" };
const emailError = { message: "メールアドレスを確認してください。", target: "$.cart.buyerIdentity.email" };
const add = (...errors: CartValidationError[]) => ({ validationAdd: { errors } });
const output = (...operations: unknown[]) => ({ operations });
const guestOutput = (...operations: unknown[]) => Buffer.from(staticOutputWasm(JSON.stringify(output(...operations))));

function validation(id: string, appLegacyId = "42"): EnabledDiscountFunction {
  return {
    id: "function-" + appLegacyId, title: "Check address", handle: "address", target: VALIDATION_TARGET, exportName: "_start",
    inputQuery: "query { buyerJourney { step } }",
    wasmBytes: guestOutput(),
    discountClasses: [], combinesWith: { product: false, order: false, shipping: false }, configuration: { unrelated: true },
    validation: {
      id, appId: "app-" + appLegacyId, appLegacyId, installationId: "installation-" + appLegacyId,
      canReadCustomers: false, blockOnFailure: false,
      metafields: [
        { namespace: "app--" + appLegacyId, key: "enabled", type: "boolean", value: "true" },
        { namespace: "app--" + appLegacyId + "--rules", key: "settings", type: "json", value: JSON.stringify({ id }) },
      ],
    },
  };
}

function checkout(...functions: EnabledDiscountFunction[]): ApplyCartValidationsParams {
  const id = "00000000-0000-4000-8000-000000000042";
  const now = new Date("2026-10-01T16:00:00Z");
  const priceContext: PriceContext = {
    now, destination: { country: "US" }, tax: { mode: "stripe", stripe: { amountMinor: 45n } },
    shipping: { zones: [{ id: "us", countries: ["US"], rates: [{ id: "standard", name: "Standard", kind: "flat", amountMinor: 200n }] }] },
    automatic: [{ id: "promo", method: "automatic", kind: "percentage", class: "product", basisPoints: 1000 }],
  };
  const address = { firstName: "Lee", lastName: "Example", address1: "Main St", city: "Madison", zip: "53703", countryCode: "US" };
  return {
    orgId: "test", functions, priceContext, step: "CHECKOUT_COMPLETION", presentmentCurrencyRate: "1.25",
    cart: {
      id, currency: "USD", token: "test-cart", attributes: [{ key: "gift", value: "yes" }], discountCodes: [],
      buyerEmail: "contact@example.test", buyerPhone: "5550123", billingAddress: mailingAddress(address), deliveryAddress: address,
      cartMetafields: [{ namespace: "app--42", key: "gift", type: "boolean", value: "true" }],
    },
    verifiedCustomer: {
      id: "buyer", legacyId: 17n, email: "account@example.test", firstName: "Ada", lastName: "Example",
      phone: "5550101", acceptsMarketing: false, tags: ["VIP"], numberOfOrders: 3, createdAt: now, updatedAt: now,
    },
    entries: [{
      line: { id, variantId: id, quantity: 2, position: 0, attributes: [], discountable: true, sellingPlanId: null },
      variant: {
        id, legacyId: "1", productId: id, title: "Variant", sku: null, priceMinor: "500", compareAtMinor: null,
        currency: "USD", inventoryTracked: false, inventoryPolicy: "deny", status: "active",
        product: { id: gid("Product", 1), legacyId: "1", title: "Tee", handle: "tee", vendor: "Test", productType: "Shirt" },
        taxable: true, requiresShipping: true, weightGrams: 100, isGiftCard: false, discountable: true, collectionIds: [], scheduled: [],
      },
    }],
    pricing: priceCart([{ id, unitMinor: 500n, quantity: 2, requiresShipping: true }], [], "USD", priceContext),
  };
}

test("a successful Wasm guest branches on the real journey step, including empty validationAdd and localized errors", async () => {
  const fn = validation("stage");
  fn.inputQuery = `query { buyerJourney { step } cart {
    cost { subtotalAmount { amount } totalAmount { amount } totalTaxAmount { amount } }
    lines { quantity cost { subtotalAmount { amount } totalAmount { amount } } }
    attribute(key: "gift") { value }
  } }`;
  fn.wasmBytes = branchWasm({
    needle: '"step":"CHECKOUT_COMPLETION"', then: output(add(addressError), add(), add(emailError)), otherwise: output(add()),
  });
  const params = checkout(fn);
  for (const step of ["CART_INTERACTION", "CHECKOUT_INTERACTION", "CHECKOUT_COMPLETION"] as const) {
    const completion = step === "CHECKOUT_COMPLETION";
    const { errors, runs } = await applyCartValidations({ ...params, step, checkoutTotalMinor: completion ? 0n : undefined });
    assert.deepEqual(errors, completion ? [addressError, emailError] : []);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].validationId, "stage");
    assert.equal(runs[0].status, "success", runs[0].errorMessage ?? undefined);
    assert.ok(runs[0].fuelUsed > 0n);
    assert.deepEqual(runs[0].inputJson, { buyerJourney: { step }, cart: {
      cost: { subtotalAmount: { amount: "9.00" }, totalAmount: { amount: completion ? "0.00" : "11.45" }, totalTaxAmount: { amount: "0.45" } },
      lines: [{ quantity: 2, cost: { subtotalAmount: { amount: "10.00" }, totalAmount: { amount: "9.00" } } }],
      attribute: { value: "yes" },
    } });
  }
  assert.deepEqual((await applyDiscountFunctions({ ...params, basePricing: params.pricing, discounts: [], priceLines: [] })).runs, []);
  assert.deepEqual(await applyPaymentCustomizations(params), { methods: null, runs: [] });
});

test("explicit storefront localization is independent of protected buyer addresses and absent without context", async () => {
  const fn = validation("locale");
  fn.inputQuery = "query { localization { language { isoCode } country { isoCode } } }";
  fn.wasmBytes = branchWasm({ needle: '"isoCode":"FR"', then: output(add(addressError)), otherwise: output() });
  const params = checkout(fn);
  const french = await applyCartValidations({ ...params, language: "FR", country: "CA" });
  assert.deepEqual(french.errors, [addressError]);
  assert.deepEqual(french.runs[0].inputJson, { localization: { language: { isoCode: "FR" }, country: { isoCode: "CA" } } });
  const regional = await applyCartValidations({ ...params, language: "pt-BR" });
  assert.deepEqual(regional.runs[0].inputJson, { localization: { language: { isoCode: "PT_BR" }, country: null } });
  const absent = await applyCartValidations(params);
  assert.deepEqual(absent.runs[0].inputJson, { localization: null });
  assert.deepEqual(absent.errors, []);
});

test("one module runs separately for each registration using only its own app and cart metafields", async () => {
  const fn = validation("first");
  fn.inputQuery = `query { ...rules cart { gift: metafield(key: "gift") { jsonValue } } }
    fragment rules on Input { validation {
      active: metafield(namespace: "$app", key: "enabled") { jsonValue }
      config: metafield(namespace: "$app:rules", key: "settings") { type jsonValue }
      foreign: metafield(namespace: "app--43", key: "enabled") { value }
      missing: metafield(key: "gift") { value }
    } }`;
  fn.wasmBytes = branchWasm({ needle: '"id":"second"', then: output(add(emailError)), otherwise: output() });
  const second = { ...fn, validation: validation("second").validation };
  const inactive = { ...fn, validation: undefined };
  const other = { ...validation("other", "44"), inputQuery: fn.inputQuery };
  const { errors, runs } = await applyCartValidations(checkout(fn, inactive, second, other));
  assert.deepEqual(errors, [emailError]);
  assert.deepEqual(runs.map(r => [r.functionId, r.validationId]), [[fn.id, "first"], [fn.id, "second"], [other.id, "other"]]);
  for (const run of runs) {
    assert.equal(run.status, "success", run.errorMessage ?? undefined);
    assert.deepEqual(run.inputJson, {
      cart: { gift: run.functionId === fn.id ? { jsonValue: true } : null },
      validation: {
        active: { jsonValue: true }, config: { type: "json", jsonValue: { id: run.validationId } }, foreign: null, missing: null,
      },
    });
  }
  assert.deepEqual(await applyCartValidations(checkout(inactive)), { errors: [], runs: [] });
});

test("withhold protected addresses, contacts, tags and order history per installation, even via aliases and fragments", async () => {
  const fn = validation("authorized");
  fn.validation!.canReadCustomers = true;
  fn.inputQuery = `query { cart {
    person: buyerIdentity { ...buyer }
    billingAddress { firstName lastName zip }
    deliveryGroups { address: deliveryAddress { firstName lastName address1 } }
  } }
  fragment buyer on BuyerIdentity { email phone customer { email numberOfOrders hasAnyTag(tags: ["vip"]) } }`;
  fn.wasmBytes = branchWasm({ needle: "contact@example.test", then: output(add(emailError)), otherwise: output() });
  const other = { ...validation("other", "44"), inputQuery: fn.inputQuery, wasmBytes: fn.wasmBytes };
  const params = checkout(fn, other);
  const { errors, runs } = await applyCartValidations(params);
  assert.deepEqual(errors, [emailError]);
  assert.deepEqual(runs[0].inputJson, { cart: {
    person: { email: "contact@example.test", phone: "5550123", customer: { email: "account@example.test", numberOfOrders: 3, hasAnyTag: true } },
    billingAddress: { firstName: "Lee", lastName: "Example", zip: "53703" },
    deliveryGroups: [{ address: { firstName: "Lee", lastName: "Example", address1: "Main St" } }],
  } });
  const withheld = { cart: { person: null, billingAddress: null, deliveryGroups: [{ address: null }] } };
  assert.deepEqual(runs[1].inputJson, withheld);
  fn.validation!.canReadCustomers = false;
  for (const verifiedCustomer of [params.verifiedCustomer, null]) {
    const narrowed = await applyCartValidations({ ...params, verifiedCustomer });
    assert.deepEqual(narrowed.errors, []);
    for (const run of narrowed.runs) assert.deepEqual(run.inputJson, withheld);
  }
});

test("invalid output, query and Wasm failures only block when configured, never disclosing diagnostics or partial operations", async () => {
  for (const block of [false, true]) {
    const invalid = validation("invalid");
    invalid.validation!.blockOnFailure = block;
    invalid.wasmBytes = Buffer.from(staticOutputWasm(JSON.stringify(output(add(emailError), add({ target: "$.cart.lines[0]", message: "internal" }))), "diagnostic"));
    const badQuery = validation("bad-query");
    badQuery.validation!.blockOnFailure = block;
    badQuery.inputQuery = "query { paymentMethods { id } }";
    const broken = validation("broken");
    broken.validation!.blockOnFailure = block;
    broken.exportName = "missing";
    const ok = validation("success");
    ok.wasmBytes = guestOutput(add(addressError));
    const { runs, errors } = await applyCartValidations(checkout(invalid, badQuery, broken, ok));
    assert.deepEqual(runs.map(r => [r.validationId, r.errorCode]), [
      ["invalid", "INVALID_OUTPUT"], ["bad-query", "INPUT_QUERY_ERROR"], ["broken", "MISSING_EXPORT"], ["success", null],
    ]);
    assert.equal(runs[0].logs, "diagnostic");
    const fallback = { target: "$.cart", message: "We couldn't validate your cart. Please try again." };
    assert.deepEqual(errors, block ? [fallback, fallback, fallback, addressError] : [addressError]);
  }
});

test("validation queries reject unrelated roots, introspection, excessive cost and non-query operations", () => {
  const query = "query { buyerJourney { step } validation { metafield(key: \"rules\") { type value } } }";
  assert.deepEqual(validateInputQuery(query, VALIDATION_TARGET), { valid: true });
  assert.equal(validateInputQuery(query, PAYMENT_METHODS_TRANSFORM_TARGET).valid, false);
  for (const invalid of [
    "query { paymentMethods { id } }", "query { enteredDiscountCodes { code } }",
    "query { cartTransform { metafield(key: \"a\") { value } } }", "query { __schema { types { name } } }",
    "mutation { buyerJourney { step } }", "query A { cart { lines { id } } } query B { buyerJourney { step } }",
    "query { buyerJourney { " + Array.from({ length: 31 }, (_, i) => "step" + i + ": step").join(" ") + " } }",
  ]) assert.equal(validateInputQuery(invalid, VALIDATION_TARGET).valid, false, invalid);
});

test("validationAdd only permits current message and target pairs at supported checkout paths", () => {
  for (const target of [
    "$.cart", "$.cart.buyerIdentity.email", "$.cart.buyerIdentity.phone", "$.cart.deliveryGroups[0].deliveryAddress.countryCode",
    "$.cart.billingAddress.firstName", "$.cart.poNumber", "$.cart.localizedField.TAX_CREDENTIAL_USE_MX",
  ]) assert.ok(validateCartValidationOutput(JSON.stringify(output(add({ target, message: "Añade el dato." })))).ok);
  for (const entry of [
    {}, { target: "$.cart", localizedMessage: "Legacy" }, { target: "$.cart", message: " " }, { target: "$.cart", message: "a\0b" },
    { ...addressError, code: "unknown" }, ...[
      "$.cart.lines[0]", "$.cart.buyerIdentity.customer.email", "$.cart.deliveryGroups[1].deliveryAddress.zip",
      "$.cart.billingAddress.name", "$.cart.localizedField.BAD_KEY", "$..cart", "$.cart\n", "__proto__",
    ].map(target => ({ target, message: "Invalid field" })),
  ]) assert.equal(validateCartValidationOutput(JSON.stringify(output({ validationAdd: { errors: [entry] } }))).ok, false, JSON.stringify(entry));
  for (const result of [null, { errors: [] }, output({}), output({ validationAdd: { errors: null } }), output({ ...add(), unknown: {} })]) {
    assert.equal(validateCartValidationOutput(JSON.stringify(result)).ok, false);
  }
});
