// What checkout.js does with the Contact and Delivery values before it gives them to Stripe (src/checkout/assets/fields.js).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { addressFormat } from "./address-format.ts";
import { deliveryProblems, isEmail, phoneOf, problem, stripeAddress } from "./assets/fields.js";

describe("Contact", () => {
  test("an email is checked on the page before Stripe is asked", () => {
    for (const ok of ["ada@example.com", " ada@example.co.uk "]) assert.ok(isEmail(ok), ok);
    for (const bad of ["", "ada", "ada@", "ada@example", "a b@example.com"]) assert.ok(!isEmail(bad), bad);
    assert.equal(problem("email", ""), "Enter an email");
    assert.equal(problem("email", "ada@x"), "Enter a valid email");
    assert.equal(problem("email", "ada@example.com"), "");
  });
});

describe("Delivery", () => {
  const f = addressFormat("US");
  const full = { country: "US", firstName: "Ada", lastName: "Lovelace", address1: "1 Main St", address2: "", city: "Austin", province: "TX", postalCode: "78701", phone: "" };
  test("a complete address has no problem, and an optional field is never one", () => {
    assert.deepEqual(deliveryProblems(full, f.required, { postalCode: f.postalPattern! }), {});
    assert.deepEqual(deliveryProblems({ ...full, firstName: "", address2: "", phone: "" }, f.required), {});
  });
  test("each missing required field says what to enter, in Shopify's words", () => {
    assert.deepEqual(deliveryProblems({ country: "US" }, f.required), {
      lastName: "Enter a last name", address1: "Enter an address", city: "Enter a city", province: "Select a state or province", postalCode: "Enter a postal code",
    });
    assert.deepEqual(deliveryProblems({}, ["address1"]), { country: "Select a country", address1: "Enter an address" });
  });
  test("a postal code that does not fit the country's pattern is a problem; a country with no pattern accepts any", () => {
    assert.deepEqual(deliveryProblems({ ...full, postalCode: "ABCDE" }, f.required, { postalCode: f.postalPattern! }), { postalCode: "Enter a valid postal code" });
    assert.deepEqual(deliveryProblems({ ...full, postalCode: "78701-1234" }, f.required, { postalCode: f.postalPattern! }), {});
    assert.deepEqual(deliveryProblems({ ...full, country: "BR", postalCode: "01310-100" }, addressFormat("BR").required), {});
  });
  test("the address handed to Stripe: one name, the country in capitals, blank parts left out", () => {
    assert.deepEqual(stripeAddress({ ...full, country: "us", address2: "  " }), {
      name: "Ada Lovelace", address: { country: "US", line1: "1 Main St", line2: undefined, city: "Austin", postal_code: "78701", state: "TX" },
    });
    assert.equal(stripeAddress({ country: "CA", lastName: "Solo" }).name, "Solo");
  });
  test("the phone is required (Stripe does not take the Session's phone blank) and needs seven digits", () => {
    assert.equal(problem("phone", "", { required: true }), "Enter a phone number");
    assert.equal(problem("phone", "12 34", { required: true }), "Enter a valid phone number");
    assert.equal(problem("phone", "+1 (512) 555-0100", { required: true }), "");
    assert.deepEqual(deliveryProblems({ ...full, phone: "" }, [...f.required, "phone"]), { phone: "Enter a phone number" });
  });
  test("the phone is null when empty", () => {
    assert.equal(phoneOf({ phone: " " }), null);
    assert.equal(phoneOf({ phone: "+1 512 555 0100" }), "+1 512 555 0100");
  });
});
