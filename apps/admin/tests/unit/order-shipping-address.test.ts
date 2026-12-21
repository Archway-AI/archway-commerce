import { describe, expect, it } from "vitest";
import type { MailingAddress } from "../../src/lib/engine-types.ts";
import { leavesRegion, orderAddressForm, shippingAddressBody } from "../../src/lib/order-shipping-address.ts";

const TORONTO: MailingAddress = {
  name: "Ada Lovelace", firstName: "Ada", lastName: "Lovelace", company: null, address1: "1 Main St", address2: null, city: "Toronto",
  province: null, provinceCode: "ON", zip: "M5V 1A1", country: "Canada", countryCode: "CA", phone: null,
};

describe("the Change shipping address form on an order", () => {
  it("starts from the order's address, and from the shop's country when the order has none", () => {
    expect(orderAddressForm(TORONTO, "US")).toEqual({ firstName: "Ada", lastName: "Lovelace", company: "", address1: "1 Main St", address2: "", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 1A1", phone: "" });
    expect(orderAddressForm(null, "US").countryCode).toBe("US");
  });

  it("sends what was filled in, trimmed, and needs a street address and a country", () => {
    const form = { ...orderAddressForm(TORONTO, "CA"), address1: " 200 Bay St ", address2: "" };
    expect(shippingAddressBody(form)).toEqual({ ok: true, address: { firstName: "Ada", lastName: "Lovelace", address1: "200 Bay St", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 1A1" } });
    expect(shippingAddressBody({ ...form, address1: " " })).toEqual({ ok: false, error: "The shipping address needs a street address." });
    expect(shippingAddressBody({ ...form, countryCode: "" })).toEqual({ ok: false, error: "The shipping address needs a country." });
  });

  it("says when the address leaves the region the order was charged for", () => {
    const form = orderAddressForm(TORONTO, "CA");
    expect(leavesRegion(TORONTO, { ...form, address1: "200 Bay St", zip: "m5v1a1" })).toBe(false);
    expect(leavesRegion(TORONTO, { ...form, provinceCode: "BC" })).toBe(true);
    expect(leavesRegion(TORONTO, { ...form, zip: "M5J 2J5" })).toBe(true);
    expect(leavesRegion(null, form)).toBe(true);
  });
});
