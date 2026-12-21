// Personal names are matched by their letters, not by one spelling, and an object with two address parts is an address.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { redactGovernedParams, redactPersonal, shouldRedactField } from "./pii.ts";

describe("personal names in any case or style", () => {
  for (const name of ["postal_code", "postalCode", "PostalCode", "postcode", "zip_code", "houseNumber", "house_number", "street", "street_address", "line1", "address_line_2", "phone_number", "phoneNumber", "mobile", "First_Name", "LAST-NAME"]) {
    test(`${name} is hidden`, () => assert.equal(shouldRedactField(name), true));
  }
  for (const name of ["id", "status", "amountMinor", "createdAt", "title", "currency", "quantity", "staffNotificationDigest", "version"]) {
    test(`${name} is not`, () => assert.equal(shouldRedactField(name), false));
  }
  test("a response hides them whatever their value", () => {
    const out = redactPersonal({ order: { postal_code: 90211, houseNumber: 5, street: "Elm", status: "open", id: 7 } }) as { order: Record<string, unknown> };
    assert.deepEqual(out.order, { postal_code: null, houseNumber: null, street: null, status: "open", id: 7 });
  });
});

describe("an object with two address parts is an address", () => {
  const hidden = (params: unknown) => redactGovernedParams("cm.draft_order.create", params) as Record<string, any>;
  test("every value inside is hidden, numbers, booleans and nested objects too, whatever the other keys are called", () => {
    const out = hidden({ shipTo: { city: 1, country_code: 2, mystery: 33333, flag: true, deep: { anything: 44444, list: [5, "x"] } }, quantity: 2 });
    assert.deepEqual(out.shipTo, { city: null, country_code: null, mystery: null, flag: null, deep: { anything: null, list: [null, null] } });
    assert.equal(out.quantity, 2);
  });
  test("one address part alone is not an address: a number under another key stays", () => {
    assert.equal(hidden({ box: { city: 1, mystery: 33333 } }).box.mystery, 33333);
  });
  test("a number under a personal key is hidden in every spelling", () => {
    const out = hidden({ postal_code: 90211, postalCode: 90211, houseNumber: 12, mobile: 15550004444, latitude: 43.6532, region: 4 });
    for (const [k, v] of Object.entries(out)) assert.equal(v, null, k);
  });
});

describe("a draft order's line and an order edit's change (CORRECT2)", () => {
  const catalogue = { variantId: "6f1c2a0e-0000-4000-8000-000000000001", productId: "6f1c2a0e-0000-4000-8000-000000000002", title: "Maple board", variantTitle: "Large", sku: "MB-L", quantity: 2, unitPriceMinor: "1900", discountMinor: "0", requiresShipping: true };
  const custom = { ...catalogue, variantId: null, productId: null, title: "Gift wrap", variantTitle: "", sku: "WRAP-1" };
  const hide = (value: unknown) => redactPersonal(value) as any;
  test("a line keeps its title, variant title and SKU, with a variant or without; its numbers stay", () => {
    assert.deepEqual(hide({ lines: [catalogue] }).lines[0], catalogue);
    assert.deepEqual(hide({ lines: [custom] }).lines[0], custom);
  });
  test("a key nobody listed is hidden whatever it holds, a number or a list as much as a string", () => {
    const line = hide({ draftOrder: { lines: [{ ...catalogue, note: "x", mystery: "words", count: 5, deep: { a: 1 }, list: ["a"] }] } }).draftOrder.lines[0];
    assert.deepEqual([line.mystery, line.count, line.deep, line.list], [null, null, { a: null }, [null]]);
    assert.equal(line.title, "Maple board");
  });
  test("an edit's change keeps ids, quantities, the price and the title of an add, with a variant or without", () => {
    const change = { op: "add", lineId: "6f1c2a0e-0000-4000-8000-000000000003", variantId: null, title: "Engraving", fromQuantity: 0, toQuantity: 1, unitPriceMinor: "500" };
    assert.deepEqual(hide({ changes: [change] }).changes[0], change);
    assert.deepEqual(hide({ changes: [{ ...change, variantId: catalogue.variantId }] }).changes[0], { ...change, variantId: catalogue.variantId });
    assert.equal(hide({ changes: [{ ...change, mystery: "words" }] }).changes[0].mystery, null);
  });
  test("a staged line of an open edit session has the same keys as a draft line and more: it is not one, and keeps its ids", () => {
    const staged = { id: "s1", orderLineId: "l1", kind: "variant", ...catalogue, fromQuantity: 0, totalMinor: "3800", restock: true };
    assert.deepEqual(hide({ calculatedOrder: { lines: [staged] } }).calculatedOrder.lines[0], staged);
  });
  test("a fulfilment order's line item, which carries a title but is neither shape, is left alone", () => {
    const item = { orderLineId: "a", variantId: "b", title: "Maple board", variantTitle: "Large", sku: "MB-L", totalQuantity: 1 };
    assert.deepEqual(hide({ lineItems: [item] }).lineItems[0], item);
  });
  test("a payment link, the staff addresses, cart attributes and an imported order's history are hidden by name; a shipping line title is not", () => {
    const out = hide({ paymentUrl: "https://pay.example/x", invoice_url: "https://pay.example/y", staffNotificationAddresses: ["a@b.example"], attributes: [{ key: "k", value: "v" }], shopifyHistory: { a: 1 }, customAttributes: [] });
    for (const [key, value] of Object.entries(out)) assert.equal(value, null, key);
    assert.equal(hide({ shippingTitle: "Courier" }).shippingTitle, "Courier");
  });
});
