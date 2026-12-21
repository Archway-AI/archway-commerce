// The collector drops a personal key however it is spelled: a custom event writes snake_case or kebab-case where the pixel writes camelCase. A stored event
// that no order links to a person cannot be found by their erasure, so it must not hold their details in the first place.
import assert from "node:assert/strict";
import { test } from "node:test";
import { redact } from "./validate.ts";

test("personal keys are dropped in any spelling, and other keys stay", () => {
  const sent = {
    first_name: "Ada", last_name: "Lovelace", full_name: "Ada Lovelace", postal_code: "0150", zip_code: "0150", phone_number: "+1555", address_1: "1 Main", address_2: "Flat 2", e_mail: "a@x.test",
    "first-name": "Ada", "Postal Code": "0150", customer_id: "c9", product_name: "Book", file_name: "a.pdf", country_code: "NO",
    nested: [{ First_Name: "Ada", quantity: 1 }],
  };
  assert.deepEqual(redact(sent), { customer_id: "c9", product_name: "Book", file_name: "a.pdf", country_code: "NO", nested: [{ quantity: 1 }] });
});
