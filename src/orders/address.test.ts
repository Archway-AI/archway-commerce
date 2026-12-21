// The MailingAddress constructor (src/orders/address.ts) on its own, with no database. db/0519 and the draft-order route are held to it in
// address-migration.test.ts and address-shape.test.ts.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { WriteError } from "../admin/input.ts";
import { countryName, mailingAddress, mailingAddressFromInput } from "./address.ts";

const refused = (value: unknown) => { try { mailingAddressFromInput(value, "address"); } catch (error) { return error instanceof WriteError ? error.status : -1; } return null; };

describe("an address read back from storage can be written again", () => {
  const street = { address1: "1 Main St", city: "Toronto", countryCode: "CA" };

  test("the keys an address output carries and no write can set are ignored, not refused", () => {
    const readOnly = { id: "gid://shopify/MailingAddress/1", legacyResourceId: "1", isDefault: true, latitude: 43.65, longitude: -79.38, country_name: "Canada", countryName: "Canada" };
    assert.deepEqual(mailingAddressFromInput({ ...street, ...readOnly }, "address"), mailingAddressFromInput(street, "address"));
    assert.deepEqual(mailingAddressFromInput({ ...street, legacy_resource_id: 7, is_default: false, latitude: null }, "address"), mailingAddressFromInput(street, "address"));
    // An address that holds nothing but read-only keys holds no address.
    assert.equal(mailingAddressFromInput({ id: "gid://shopify/MailingAddress/1", isDefault: true }, "address"), null);
  });

  test("a country code 0519 kept, whatever its length, is kept as it is", () => {
    const stored = mailingAddress({ address1: "1 Main St", countryCode: "CAN" })!;
    assert.deepEqual({ countryCode: stored.countryCode, country: stored.country }, { countryCode: "CAN", country: "CAN" });
    assert.deepEqual(mailingAddressFromInput(stored, "address"), stored);
  });

  test("what the constructor made reads back as itself", () => {
    for (const code of ["CA", "CAN", "ZZ", "QQ", "ca"]) {
      const made = mailingAddress({ ...street, countryCode: code })!;
      assert.deepEqual(mailingAddressFromInput(made, "address"), made, code);
    }
  });

  test("a name no address has, a flag or a list where text belongs, and two values for one field are still refused", () => {
    assert.equal(refused({ ...street, deliveryNotes: "leave at the door" }), 400);
    assert.equal(refused({ ...street, delivery: { notes: ["gate code"] } }), 400);
    assert.equal(refused({ ...street, address1: true }), 400);
    assert.equal(refused({ ...street, address1: ["1 Main St"] }), 400);
    assert.equal(refused({ zip: "M5V 1A1", postcode: "K1A 0B1" }), 400);
    assert.equal(refused({ ...street, countryCode: "FR", country_code: "DE" }), 400);
    assert.equal(refused("1 Main St, Toronto"), 400);
    assert.equal(refused({ ...street, deliveryNotes: "x", id: "gid://1" }), 400, "a read-only key does not excuse a name no address has");
  });
});

describe("a country code the runtime has no name for gives no country name", () => {
  test("it is the code itself, as db/0519 gives, not Intl's \"Unknown Region\"", () => {
    for (const code of ["ZZ", "QQ", "zz"]) {
      assert.equal(countryName(code), code.toUpperCase(), code);
      assert.equal(mailingAddress({ address1: "1 Rd", countryCode: code })!.country, code.toUpperCase(), code);
    }
    assert.equal(countryName("840"), "840", "a UN number is no two-letter code; 0519 has no name for it");
    assert.equal(countryName("CAN"), "CAN");
    assert.equal(countryName("CA"), "Canada");
    assert.equal(countryName(null), null);
  });
});
