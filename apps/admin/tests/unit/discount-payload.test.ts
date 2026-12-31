import { describe, expect, it } from "vitest";
import { discountDetails, discountMoneyProblem, shippingCountryProblem, blankDiscount, buildDiscountPayload, discountStateFrom, type DiscountFormState } from "../../src/lib/discount-form.ts";

const base = (over: Partial<DiscountFormState>): DiscountFormState => ({ ...blankDiscount("product"), code: "SAVE10", ...over });

describe("buildDiscountPayload handles each discount type", () => {
  it("amount off products: percentage on specific products with a minimum quantity, one customer, limits, dates and combinations", () => {
    const body = buildDiscountPayload(base({
      valueKind: "percentage", value: "15", appliesTo: "products", items: [{ id: "p1", label: "Tee" }],
      eligibility: "customers", customers: [{ id: "c1", label: "Ada" }],
      minimum: "quantity", minQuantity: "2", limitTotal: true, usageLimit: "50", oncePerCustomer: true,
      combines: { product: false, order: true, shipping: false }, startsAt: "2026-12-10T09:00", hasEnd: true, endsAt: "2026-12-31T23:00",
    }), "CAD", "create");
    expect(body).toMatchObject({
      method: "code", code: "SAVE10", kind: "percentage", class: "product", percentOff: 15, amountOffMinor: null,
      appliesTo: "products", productIds: ["p1"], collectionIds: [], customerIds: ["c1"], minQuantity: 2, minSubtotalMinor: 0,
      usageLimit: 50, oncePerCustomer: true, combinesWith: { product: false, order: true, shipping: false },
      startsAt: new Date("2026-12-10T09:00").toISOString(), endsAt: new Date("2026-12-31T23:00").toISOString(),
    });
  });

  it("amount off products on collections with a fixed amount and a minimum purchase amount", () => {
    const body = buildDiscountPayload(base({ valueKind: "fixed_amount", value: "5.00", appliesTo: "collections", items: [{ id: "k1", label: "Hats" }], minimum: "amount", minAmount: "40" }), "CAD", "create");
    expect(body).toMatchObject({ kind: "fixed_amount", class: "product", amountOffMinor: 500, currency: "CAD", percentOff: null, appliesTo: "collections", collectionIds: ["k1"], productIds: [], minSubtotalMinor: 4000, minQuantity: 0 });
  });

  it("amount off order is whole-order and carries no product scope; an automatic discount has a title and no code or limits", () => {
    const body = buildDiscountPayload({ ...blankDiscount("order"), method: "automatic", title: "Spring", value: "10" }, "CAD", "create");
    expect(body).toMatchObject({ method: "automatic", code: null, title: "Spring", kind: "percentage", class: "order", percentOff: 10, appliesTo: "all", usageLimit: null, oncePerCustomer: false });
  });

  it("buy X get Y: buys N of chosen products, gets M of chosen collections at a percentage or free", () => {
    const body = buildDiscountPayload({ ...blankDiscount("bxgy"), code: "B2G1", buyQuantity: "2", buyAppliesTo: "products", buyItems: [{ id: "p1", label: "Tee" }], getQuantity: "1", getAppliesTo: "collections", getItems: [{ id: "k1", label: "Socks" }], getValue: "free" }, "CAD", "create");
    expect(body).toMatchObject({ kind: "buy_x_get_y", class: "product", buyQuantity: 2, getQuantity: 1, percentOff: 100, appliesTo: "products", productIds: ["p1"], getAppliesTo: "collections", getCollectionIds: ["k1"], getProductIds: [] });
    const pct = buildDiscountPayload({ ...blankDiscount("bxgy"), code: "B1", buyItems: [{ id: "p1", label: "Tee" }], buyAppliesTo: "products", getItems: [{ id: "p2", label: "Cap" }], getAppliesTo: "products", getValue: "percentage", getPercent: "50" }, "CAD", "create");
    expect(pct.percentOff).toBe(50);
  });

  it("free shipping: all countries, or selected ones with a rate cap", () => {
    const all = buildDiscountPayload({ ...blankDiscount("shipping"), code: "SHIPFREE" }, "CAD", "create");
    expect(all).toMatchObject({ kind: "free_shipping", class: "shipping", percentOff: null, amountOffMinor: null, countries: [], maxShippingMinor: null });
    const some = buildDiscountPayload({ ...blankDiscount("shipping"), code: "SHIPCA", countryMode: "selected", countryCodes: "ca, us", excludeRates: true, maxShipping: "20" }, "CAD", "create");
    expect(some).toMatchObject({ countries: ["CA", "US"], maxShippingMinor: 2000 });
  });

  it("an edit leaves method, kind, class and code out", () => {
    const body = buildDiscountPayload(base({}), "CAD", "edit");
    for (const k of ["method", "kind", "class", "code"]) expect(body).not.toHaveProperty(k);
  });

  it("round-trips a stored discount into the form", () => {
    const state = discountStateFrom({
      id: "d", version: 3, method: "code", code: "TEE", title: "TEE", kind: "percentage", class: "product", percentOff: "15.00", amountOffMinor: null, currency: null,
      minSubtotalMinor: "0", minQuantity: 3, appliesTo: "products", productIds: ["p1"], collectionIds: [], customerIds: [], oncePerCustomer: false,
      buyQuantity: null, getQuantity: null, getAppliesTo: "all", getProductIds: [], getCollectionIds: [], maxShippingMinor: null, countries: [],
      startsAt: "2026-12-10T14:00:00.000Z", endsAt: null, usageLimit: 10, usedCount: 0, active: true, combinesWith: { product: true, order: false, shipping: false },
    } as never, "CAD");
    expect(state).toMatchObject({ value: "15", appliesTo: "products", minimum: "quantity", minQuantity: "3", limitTotal: true, usageLimit: "10", hasEnd: false });
    expect(state.items).toEqual([{ id: "p1", label: "p1" }]);
  });
});

it.each([["JPY", "12.5"], ["USD", "9.999"], ["USD", ""]])("checks each enabled discount amount in %s (%s)", (currency, value) => {
  expect(discountMoneyProblem(base({ valueKind: "fixed_amount", value }), currency)).toContain("Amount off");
  expect(discountMoneyProblem(base({ minimum: "amount", minAmount: value }), currency)).toContain("Minimum purchase");
  expect(discountMoneyProblem(base({ type: "shipping", excludeRates: true, maxShipping: value }), currency)).toContain("Maximum shipping");
  expect(discountMoneyProblem(base({ type: "shipping", excludeRates: false, maxShipping: value }), currency)).toBeNull();
});

it("previews the specific reward and constraints before saving", () => {
  const details = (over: Partial<DiscountFormState>) => discountDetails(base(over), "UTC", "CAD").join(" ");
  expect(details({ type: "order", value: "15", minimum: "amount", minAmount: "80" })).toContain("15% off All customers Minimum purchase of CAD 80");
  expect(details({ type: "bxgy", buyQuantity: "3", getItems: [{ id: "a", label: "Pen" }] })).toContain("Buy 3 (Choose items) Get 1 (Pen) free");
  expect(details({ type: "shipping", excludeRates: true, maxShipping: "12" })).toContain("Maximum shipping rate: CAD 12");
  expect(details({ valueKind: "fixed_amount", value: "9", items: [{ id: "a", label: "Pen" }] })).toContain("CAD 9 off Pen");
});

it("never turns a blank selection into shipping to all countries", () => {
  const check = (countryCodes: string) => shippingCountryProblem({ ...blankDiscount("shipping"), countryMode: "selected", countryCodes });
  expect(check(" , ")).toContain("two-letter");
  expect(check("US, CAN")).toContain("two-letter");
  expect(check("ca, US")).toBeNull();
});
