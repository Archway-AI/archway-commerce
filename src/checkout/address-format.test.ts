// Contact and Delivery are the engine's own server-rendered fields, laid out the way Shopify lays an address out per country.
// A blocked or slow Stripe frame must not blank them, so they are in the page's HTML before any script runs.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { checkoutSettings } from "../db/schema.ts";
import { addressFormat, deliveryFieldsHtml, FORMATS, formatKeyOf, requiredAttr, sameProvince } from "./address-format.ts";
import { FakeStripe, fakeDeps, newCart, seedShop, testApp, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

describe("address formats per country (Shopify's field set and order)", () => {
  test("US: state and ZIP code on the city row, the 50 states, DC and the territories as a list", () => {
    const f = addressFormat("US");
    assert.deepEqual(f.rows, [["firstName", "lastName"], ["company"], ["address1"], ["address2"], ["city", "province", "postalCode"]]);
    assert.equal(f.provinceLabel, "State");
    assert.equal(f.postalLabel, "ZIP code");
    assert.deepEqual(f.required, ["lastName", "address1", "city", "province", "postalCode"]);
    assert.ok(f.provinces!.length >= 51 && f.provinces!.some(([code, name]) => code === "CA" && name === "California") && f.provinces!.some(([code]) => code === "DC"));
  });
  test("CA: province and postal code with a pattern, the 13 provinces and territories", () => {
    const f = addressFormat("CA");
    assert.equal(f.provinceLabel, "Province");
    assert.equal(f.postalLabel, "Postal code");
    assert.equal(f.provinces!.length, 13);
    assert.ok(new RegExp(f.postalPattern!).test("M5V 2T6") && !new RegExp(f.postalPattern!).test("12345"));
  });
  test("GB: no province, the postcode on a row of its own after the city", () => {
    const f = addressFormat("GB");
    assert.deepEqual(f.rows.slice(-2), [["city"], ["postalCode"]]);
    assert.equal(f.postalLabel, "Postcode");
    assert.ok(!f.rows.flat().includes("province"));
    assert.deepEqual(f.required, ["lastName", "address1", "city", "postalCode"]);
  });
  test("AU: state or territory as a list, postcode", () => {
    const f = addressFormat("AU");
    assert.equal(f.provinceLabel, "State/territory");
    assert.equal(f.postalLabel, "Postcode");
    assert.equal(f.provinces!.length, 8);
  });
  test("DE, FR, NL, ES, IT put the postal code before the city and take no province", () => {
    for (const code of ["DE", "FR", "NL", "ES", "IT"]) {
      const f = addressFormat(code);
      assert.deepEqual(f.rows.at(-1), ["postalCode", "city"], code);
      assert.ok(!f.rows.flat().includes("province"), code);
      assert.equal(f.postalLabel, "Postal code");
    }
  });
  test("a country with no format of its own gets the generic one: optional region and postal code", () => {
    assert.equal(formatKeyOf("ZZ"), "generic");
    assert.equal(formatKeyOf("us"), "US");
    const f = addressFormat("BR");
    assert.ok(f.rows.flat().includes("province") && f.rows.flat().includes("postalCode"));
    assert.deepEqual(f.required, ["lastName", "address1", "city"]);
    assert.equal(f.provinces, undefined, "free text");
  });
  test("every format puts the phone on its own row, and the phone is required: the Session collects one and Stripe does not take it blank", () => {
    for (const f of Object.values(FORMATS)) assert.ok(!f.rows.flat().includes("phone" as never), "not in a layout row");
    for (const country of ["US", "CA", "GB", "AU", "DE", "BR"]) assert.ok(requiredAttr(country).split(" ").includes("phone"), country);
  });
});

describe("the delivery fields as HTML", () => {
  test("the shop's required and excluded fields apply to each delivery layout without changing the country defaults", () => {
    const settings = { fullNameRequirement: "FIRST_AND_LAST", companyField: "DONT_INCLUDE", addressLine2Field: "REQUIRED" } as const;
    for (const country of ["US", "CA", "GB", "AU", "DE", "BR"]) {
      const html = deliveryFieldsHtml(country, { settings, compact: true });
      assert.match(html, /for="f-firstName">First name<\/label>/);
      assert.match(html, /name="firstName"[^>]*required/);
      assert.match(html, /name="address2"[^>]*required/);
      assert.doesNotMatch(html, /name="company"/);
      const required = requiredAttr(country, "OPTIONAL", settings).split(" ");
      assert.ok(required.includes("firstName") && required.includes("address2") && !required.includes("company"));
      const other = deliveryFieldsHtml(country, { settings: { fullNameRequirement: "LAST_ONLY", companyField: "REQUIRED", addressLine2Field: "DONT_INCLUDE" } });
      assert.doesNotMatch(other, /name="firstName"[^>]*required|name="address2"/);
      assert.match(other, /name="company"[^>]*required/);
    }
  });

  test("labels, autocomplete tokens, required marks and the state list come from the format", () => {
    const html = deliveryFieldsHtml("US", { values: { firstName: "Ada", province: "CA" } });
    assert.match(html, /<label[^>]*for="f-firstName"[^>]*>First name \(optional\)<\/label>/);
    assert.match(html, /<input[^>]*id="f-firstName"[^>]*name="firstName"[^>]*autocomplete="given-name"[^>]*value="Ada"/);
    assert.match(html, /autocomplete="family-name"[^>]*required|required[^>]*autocomplete="family-name"/);
    assert.match(html, /autocomplete="address-line1"/);
    assert.match(html, /autocomplete="address-line2"/);
    assert.match(html, /autocomplete="address-level2"/);
    assert.match(html, /<select[^>]*name="province"[^>]*autocomplete="address-level1"/);
    assert.match(html, /<option value="CA" selected>California<\/option>/);
    assert.match(html, /autocomplete="postal-code"[^>]*/);
    assert.match(html, />ZIP code</);
    assert.match(html, /<input[^>]*type="tel"[^>]*name="phone"[^>]*autocomplete="tel"/);
    assert.match(html, /<label[^>]*for="f-phone"[^>]*>Mobile number<\/label>/);
    assert.match(html, /<input[^>]*type="tel"[^>]*name="phone"[^>]*required aria-required="true"/);
  });
  test("a value is escaped", () => {
    const html = deliveryFieldsHtml("US", { values: { address1: `"><script>x</script>` } });
    assert.ok(!html.includes("<script>"));
  });
});

describe("the checkout page carries Contact and Delivery without Stripe", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  before(async () => { t = await testDatabase("addr"); shop = await seedShop(t.db, { stockA: 100 }); });
  after(async () => { await t.drop(); });

  const page = async (deps = fakeDeps(new FakeStripe(), { shippingCountries: ["US", "CA", "GB", "DE", "BR"] })) => {
    const app = testApp(t.db, deps);
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
    const res = await app.request(`/checkout/${cart.token}?key=${cart.key}`);
    assert.equal(res.status, 200);
    return res.text();
  };

  test("Contact: an email field with its autocomplete token and no Stripe mount point", async () => {
    const html = await page();
    assert.match(html, /<input[^>]*type="email"[^>]*name="email"[^>]*autocomplete="email"/);
    assert.match(html, /<label[^>]*for="f-email"[^>]*>Email<\/label>/);
    assert.ok(!html.includes('id="contact-element"'), "Stripe no longer draws Contact");
  });

  test("Delivery: a country list of the allowed countries, the fields of the first country, and a template for each other layout", async () => {
    const html = await page();
    assert.ok(!html.includes('id="address-element"'), "Stripe no longer draws Delivery");
    const select = /<select[^>]*name="country"[\s\S]*?<\/select>/.exec(html)?.[0] ?? "";
    for (const name of ["United States", "Canada", "United Kingdom", "Germany", "Brazil"]) assert.ok(select.includes(`>${name}<`), name);
    assert.ok(!select.includes(">France<"), "only the allowed countries");
    assert.match(select, /<option value="US"[^>]*data-format="US"/);
    assert.match(select, /<option value="BR"[^>]*data-format="generic"/);
    assert.match(html, /<div id="delivery-fields"[^>]*data-format="(US|CA)"/);
    for (const key of ["US", "CA", "GB", "EU", "generic"]) assert.match(html, new RegExp(`<template id="format-${key}"[^>]*>`), key);
    assert.ok(!html.includes('<template id="format-AU"'), "no template for a layout no allowed country uses");
  });

  test("a cart's delivery address and email fill the fields", async () => {
    const app = testApp(t.db, fakeDeps(new FakeStripe(), { shippingCountries: ["US", "CA"] }));
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }], [], "ada@example.com", { country: "CA", province: "ON", address1: "1 King St", city: "Toronto", zip: "M5V 2T6", lastName: "Lovelace" });
    const html = await (await app.request(`/checkout/${cart.token}?key=${cart.key}`)).text();
    assert.match(html, /name="email"[^>]*value="ada@example\.com"/);
    assert.match(html, /<option value="CA"[^>]*selected/);
    assert.match(html, /<option value="ON" selected>Ontario<\/option>/);
    assert.match(html, /name="address1"[^>]*value="1 King St"/);
    assert.match(html, /name="postalCode"[^>]*value="M5V 2T6"/);
  });

  test("the Session collects the shipping address, and a phone number only when Settings > Checkout requires one, so updatePhoneNumber is accepted then", async () => {
    const stripe = new FakeStripe();
    const app = testApp(t.db, fakeDeps(stripe));
    const open = async () => {
      const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
      const html = await (await app.request(`/checkout/${cart.token}?key=${cart.key}`)).text();
      return { html, params: stripe.last().params };
    };
    // No settings row: DONT_INCLUDE by default. No phone field, and the session collects none.
    const plain = await open();
    assert.ok(plain.params.shipping_address_collection);
    assert.equal(plain.params.phone_number_collection, undefined);
    assert.ok(!plain.html.includes('name="phone"'));
    await t.db.insert(checkoutSettings).values({ orgId: shop.orgId, shippingPhone: "REQUIRED" });
    try {
      const required = await open();
      assert.ok(required.params.shipping_address_collection);
      assert.deepEqual(required.params.phone_number_collection, { enabled: true });
      assert.match(required.html, /<input[^>]*type="tel"[^>]*name="phone"[^>]*required aria-required="true"/);
    } finally {
      await t.db.delete(checkoutSettings).where(eq(checkoutSettings.orgId, shop.orgId));
    }
  });
});

// Two spellings of one province are one tax region. Stripe gives a state as typed ("Ontario"), Shopify's input gives a code ("ON").
describe("sameProvince: a province by its code or its name, without case, spaces or accents", () => {
  test("a code and a name of one province are the same, both ways, in Canada and the United States", () => {
    assert.equal(sameProvince("CA", "ON", "Ontario"), true);
    assert.equal(sameProvince("CA", "Ontario", "ON"), true);
    assert.equal(sameProvince("US", "California", "CA"), true);
    assert.equal(sameProvince("US", "CA", "california"), true);
    assert.equal(sameProvince("CA", " british  columbia ", "bc"), true);
    assert.equal(sameProvince("CA", "Québec", "QC"), true);
    assert.equal(sameProvince("CA", "CA-ON", "on"), true);
    assert.equal(sameProvince("ca", "on", "ONTARIO"), true);
  });
  test("two provinces are different, by code or by name", () => {
    assert.equal(sameProvince("CA", "ON", "AB"), false);
    assert.equal(sameProvince("CA", "Ontario", "Alberta"), false);
    assert.equal(sameProvince("US", "New York", "NJ"), false);
  });
  test("what cannot be read is no difference: no province on a side, an unknown name, a country with no list", () => {
    assert.equal(sameProvince("CA", null, null), true);
    assert.equal(sameProvince("CA", "", "ON"), true);
    assert.equal(sameProvince("CA", "Ontarioo", "AB"), true);
    assert.equal(sameProvince("GB", "Greater London", "London"), true);
    assert.equal(sameProvince(null, "ON", "AB"), true);
  });
});
