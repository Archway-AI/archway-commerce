import { describe, expect, it } from "vitest";
import { addressLine, refusalMessage, relocationTargets, stockSummary, type ShopLocation } from "../../src/lib/inv/location-types.ts";
import { receiptProblem, actionsFor, buildPurchaseOrderBody, calendarDate, draftTotals, remainingOnLine, toMinor, type DraftLine } from "../../src/lib/inv/po-types.ts";
import { minorToInput } from "../../src/lib/format.ts";

const line = (over: Partial<DraftLine> = {}): DraftLine => ({ inventoryItemId: "i1", productTitle: "Canvas Tote Bag", variantTitle: "Natural", sku: "TOTE-N", imageUrl: null, quantity: "3", unitCost: "12.50", ...over });

describe("purchase order money", () => {
  it("adds in minor units so 0.1 + 0.2 style sums stay exact", () => {
    expect(draftTotals([line({ quantity: "3", unitCost: "0.10" }), line({ inventoryItemId: "i2", quantity: "3", unitCost: "0.20" })], "USD")).toEqual({ quantity: 6, costMinor: 90 });
  });
  it("counts an unfilled line as zero and treats yen as whole units", () => {
    expect(draftTotals([line({ quantity: "", unitCost: "" })], "USD")).toEqual({ quantity: 0, costMinor: 0 });
    expect(toMinor("1500", "JPY")).toBe(1500);
    expect(minorToInput(1500, "JPY")).toBe("1500");
    expect(minorToInput(1250, "USD")).toBe("12.50");
  });
  it("refuses a negative or non-numeric cost", () => {
    expect(toMinor("-1", "USD")).toBeNull();
    expect(toMinor("abc", "USD")).toBeNull();
    expect(toMinor("", "USD")).toBeNull();
  });
});

describe("purchase order body", () => {
  const base = { supplierName: "Acme Textiles", supplierEmail: "", supplierPhone: "", destinationLocationId: "loc1", currencyCode: "USD", referenceNumber: "", paymentTerms: "", expectedDate: "", note: "", tags: [], lines: [line()] };
  it("rejects impossible arrival dates", () => {
    expect(buildPurchaseOrderBody({ ...base, expectedDate: "2027-02-29" })).toHaveProperty("error");
  });
  it("builds the engine body with decimal strings and drops empty optional fields", () => {
    const built = buildPurchaseOrderBody(base);
    expect(built).toEqual({
      body: { supplier: { name: "Acme Textiles" }, destinationLocationId: "loc1", currencyCode: "USD", tags: [], lineItems: [{ inventoryItemId: "i1", quantity: 3, unitCost: { amount: "12.50" } }] },
    });
  });
  it("says in plain words what is missing", () => {
    expect(buildPurchaseOrderBody({ ...base, supplierName: " " })).toEqual({ error: "Enter the supplier's name." });
    expect(buildPurchaseOrderBody({ ...base, lines: [] })).toEqual({ error: "Add at least one product." });
    expect(buildPurchaseOrderBody({ ...base, lines: [line({ quantity: "0" })] })).toEqual({ error: "Enter a whole quantity of 1 or more for Canvas Tote Bag." });
    expect(buildPurchaseOrderBody({ ...base, lines: [line({ unitCost: "" })] })).toEqual({ error: "Enter a cost per unit for Canvas Tote Bag." });
  });
});

describe("purchase order status", () => {
  it("offers only the actions available in each state", () => {
    expect(actionsFor("DRAFT")).toEqual({ edit: true, order: true, receive: false, close: false, remove: true });
    expect(actionsFor("ORDERED")).toEqual({ edit: false, order: false, receive: true, close: true, remove: false });
    expect(actionsFor("PARTIALLY_RECEIVED").receive).toBe(true);
    expect(actionsFor("RECEIVED")).toEqual({ edit: false, order: false, receive: false, close: false, remove: false });
    expect(actionsFor("CLOSED").receive).toBe(false);
  });
  it("counts what is still to arrive without going below zero", () => {
    expect(remainingOnLine({ quantity: 10, receivedQuantity: 4, rejectedQuantity: 1 })).toBe(5);
    expect(remainingOnLine({ quantity: 10, receivedQuantity: 10, rejectedQuantity: 2 })).toBe(0);
  });
  it("shows a calendar date without a time zone shift", () => {
    expect(calendarDate("2026-12-03", 2026)).toBe("Dec 3");
    expect(calendarDate("2027-01-02", 2026)).toBe("Jan 2, 2027");
    expect(calendarDate(null, 2026)).toBe("—");
  });
});

describe("locations", () => {
  const loc = (id: string, active = true): ShopLocation => ({ id, name: id, address: {}, fulfillsOnlineOrders: true, isDefault: false, active });
  it("writes the address on one line and stock in words", () => {
    expect(addressLine({ city: "Brooklyn", provinceCode: "NY", countryCode: "US", zip: null })).toBe("Brooklyn, NY, United States");
    expect(stockSummary(undefined)).toBe("No stock");
    expect(stockSummary({ onHand: 12, committed: 0, incoming: 3, items: 2 })).toBe("12 in stock, 3 on the way");
  });
  it("offers only other active locations to move stock to", () => {
    expect(relocationTargets([loc("a"), loc("b"), loc("c", false)], "a").map((l) => l.id)).toEqual(["b"]);
  });
  it("shows the engine's message, or a sentence for a bare code, and never a code", () => {
    expect(refusalMessage({ message: "Stock is still on its way.", code: "LOCATION_HAS_INCOMING_INVENTORY" })).toBe("Stock is still on its way.");
    expect(refusalMessage({ message: "CANNOT_DISABLE_DEFAULT_LOCATION", code: "CANNOT_DISABLE_DEFAULT_LOCATION" })).toMatch(/default location/);
    expect(refusalMessage({ code: "SOMETHING_NEW" })).toBe("This location could not be deactivated.");
  });
});

it("checks accepted and rejected units together against the line remaining", () => {
  expect(receiptProblem(3, 1, 4, "Cup")).toBeNull();
  expect(receiptProblem(1, 1, 4, "Cup")).toBeNull();
  expect(receiptProblem(4, 1, 4, "Cup")).toContain("Only 4 of Cup");
  expect(receiptProblem(-1, 1, 4, "Cup")).toContain("zero or more");
  expect(receiptProblem(0.5, 0, 4, "Cup")).toContain("whole numbers");
});
