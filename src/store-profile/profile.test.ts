// store-profile.json, a shop's settings as one versioned file. The parser is strict (an unknown key is refused by its path), the
// plan holds only the changes the shop needs (so applying a file twice changes nothing the second time), and the plan never deletes. All data here
// is synthetic.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkoutDefaults } from "../shop/preferences.ts";
import { parseTheme } from "../checkout/theme.ts";
import { exportProfile, parseStoreProfile, planProfile } from "./profile.ts";
import type { ShopSnapshot } from "./profile.ts";

const EMPTY: ShopSnapshot = {
  shop: { name: "Synthetic Supply Co", email: null, contactEmail: null, ianaTimezone: null, unitSystem: "METRIC_SYSTEM", weightUnit: "GRAMS", brand: { slogan: null, shortDescription: null, logoUrl: null, squareLogoUrl: null, coverUrl: null } },
  checkoutTheme: { theme: null, version: 0 },
  checkoutSettings: checkoutDefaults, checkoutBlocks: { blocks: [], version: 0 },
  policies: [],
  notifications: [{ handle: "order_confirmation", enabled: true, canDisable: false, subject: "Order {{ name }} confirmed", defaultSubject: "Order {{ name }} confirmed", copy: { heading: null, introText: null, ctaLabel: null, footerText: null }, version: 0 }],
  shipping: { zones: [] },
  markets: [],
  exchangeRates: [],
};

test("a legacy shop address with extra personal fields cannot leak into a profile export", () => {
  const legacy = { address1: "1 Example", firstName: "Private" };
  const snapshot = { ...EMPTY, shop: { ...EMPTY.shop, address: legacy } };
  const exported = exportProfile(snapshot);
  assert.equal(exported.shop?.address, undefined);
  assert.deepEqual(planProfile(snapshot, parseStoreProfile(exported)), []);
  assert.throws(() => parseStoreProfile({ version: 1, shop: { address: legacy } }), /shop.address/);
});

const PROFILE = {
  $schema: "https://example.invalid/store-profile.v1.json",
  version: 1,
  description: "A synthetic shop",
  shop: { name: "Synthetic Supply Co", contactEmail: "hello@synthetic-supply.example" },
  brand: { slogan: "Small batches" },
  checkoutTheme: { accentColor: "#7C3AED", borderRadiusPx: 4 },
  policies: [{ type: "REFUND_POLICY", body: "Returns within 30 days." }],
  notifications: { order_confirmation: { subject: "Thanks for order {{ name }}", heading: "Thank you!" } },
  shippingRates: { zones: [{ name: "Domestic", countries: ["US"], rates: [{ name: "Standard", kind: "flat", amountMinor: "700" }] }] },
  markets: [{ handle: "ca", name: "Canada", regions: ["CA"], baseCurrency: "CAD" }],
  exchangeRates: [{ quoteCurrency: "CAD", rate: "1.3500" }],
};

test("the parser takes version 1 and refuses an unknown key or version by its path", () => {
  assert.equal(parseStoreProfile(PROFILE).version, 1);
  const refusal = (raw: unknown) => {
    try {
      parseStoreProfile(raw);
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  };
  assert.match(refusal({ ...PROFILE, version: 2 }) ?? "", /version/);
  assert.match(refusal({ ...PROFILE, shop: { ...PROFILE.shop, password: "x" } }) ?? "", /shop\.password/);
  assert.match(refusal({ ...PROFILE, notifications: { order_confirmation: { body: "<p>x</p>" } } }) ?? "", /notifications\.order_confirmation\.body/);
  assert.match(refusal({ ...PROFILE, notifications: { no_such_mail: { subject: "x" } } }) ?? "", /no_such_mail/);
  assert.match(refusal({ ...PROFILE, shippingRates: { zones: [{ name: "Z", countries: ["US"], rates: [{ name: "R", kind: "flat", amountMinor: 7 }] }] } }) ?? "", /amountMinor/);
  assert.match(refusal({ ...PROFILE, checkoutTheme: { accentColor: "red" } }) ?? "", /accentColor/);
  assert.match(refusal({ ...PROFILE, extra: true }) ?? "", /extra/);
});

test("the plan for a new shop sets each section through the admin API, and creates rates under the zone it creates", () => {
  const steps = planProfile(EMPTY, parseStoreProfile(PROFILE));
  assert.deepEqual(steps.map((s) => `${s.method} ${s.path}`), [
    "PATCH /shop",
    "PUT /brand",
    "PUT /checkout-theme",
    "PUT /policies",
    "PATCH /notifications/order_confirmation",
    "POST /shipping/zones",
    "POST /shipping/zones/{zone}/rates",
    "PUT /exchange-rates",
    "POST /markets",
  ]);
  assert.deepEqual(steps[0].body, { contactEmail: "hello@synthetic-supply.example" }, "only the fields that differ");
  assert.equal(steps[6].zone, "Domestic", "a new zone's rates name it outside the path");
  assert.deepEqual(steps[1].body, { slogan: "Small batches", shortDescription: null, logoUrl: null, squareLogoUrl: null, coverUrl: null }, "PUT /brand replaces every field, so the plan keeps the others");
  assert.deepEqual(steps[2].body, { accentColor: "#7C3AED", borderRadiusPx: 4, expectedVersion: 0 });
  assert.deepEqual(steps[4].body, { subject: "Thanks for order {{ name }}", heading: "Thank you!", expectedVersion: 0 });
  assert.deepEqual(steps[8].body, { name: "Canada", handle: "ca", regions: [{ countryCode: "CA" }], currencySettings: { baseCurrency: "CAD" } });
});

test("a shop that already matches needs no step, a trailing zero in a rate is the same rate, and the plan never deletes", () => {
  const matching: ShopSnapshot = {
    shop: { ...EMPTY.shop, contactEmail: "hello@synthetic-supply.example", brand: { ...EMPTY.shop.brand, slogan: "Small batches" } },
    checkoutSettings: checkoutDefaults, checkoutBlocks: { blocks: [], version: 0 },
    checkoutTheme: { theme: parseTheme({ accentColor: "#7C3AED", borderRadiusPx: 4 }), version: 3 },
    policies: [{ type: "REFUND_POLICY", body: "Returns within 30 days." }, { type: "PRIVACY_POLICY", body: "Kept." }],
    notifications: [{ ...EMPTY.notifications[0], subject: "Thanks for order {{ name }}", copy: { ...EMPTY.notifications[0].copy, heading: "Thank you!" }, version: 4 }],
    shipping: { zones: [
      { id: "z1", version: 2, name: "Domestic", countries: ["US"], regions: [], active: true, rates: [{ id: "r1", version: 1, name: "Standard", kind: "flat", amountMinor: "700", minWeightGrams: null, maxWeightGrams: null, minSubtotalMinor: null, maxSubtotalMinor: null, freeOverMinor: null, active: true }] },
      { id: "z2", version: 1, name: "Not in the file", countries: ["GB"], regions: [], active: true, rates: [] },
    ] },
    markets: [{ uuid: "m1", version: 1, handle: "ca", name: "Canada", enabled: true, regions: [{ countryCode: "CA" }], currencySettings: { baseCurrency: "CAD" } }],
    exchangeRates: [{ quoteCurrency: "CAD", rate: "1.35" }],
  };
  assert.deepEqual(planProfile(matching, parseStoreProfile(PROFILE)), []);

  const changed = planProfile(matching, parseStoreProfile({ ...PROFILE, shippingRates: { zones: [{ name: "Domestic", countries: ["US", "CA"], rates: [{ name: "Standard", kind: "flat", amountMinor: "900" }] }] } }));
  assert.deepEqual(changed.map((s) => `${s.method} ${s.path}`), ["PATCH /shipping/zones/z1", "PATCH /shipping/rates/r1"]);
  assert.deepEqual(changed[0].body, { countries: ["US", "CA"], expectedVersion: 2 });
  assert.deepEqual(changed[1].body, { amountMinor: "900", expectedVersion: 1 });
  assert.ok(changed.every((s) => (s.method as string) !== "DELETE"));
});

test("an export applied to the shop it came from plans nothing", () => {
  const snapshot: ShopSnapshot = {
    ...EMPTY,
    shop: { ...EMPTY.shop, contactEmail: "hello@synthetic-supply.example", brand: { ...EMPTY.shop.brand, slogan: "Small batches" } },
    policies: [{ type: "REFUND_POLICY", body: "Returns within 30 days." }],
    notifications: [{ ...EMPTY.notifications[0], copy: { ...EMPTY.notifications[0].copy, footerText: "See you soon" }, version: 2 }],
    exchangeRates: [{ quoteCurrency: "CAD", rate: "1.35" }],
  };
  const exported = exportProfile(snapshot);
  assert.equal(exported.version, 1);
  assert.deepEqual(exported.notifications, { order_confirmation: { footerText: "See you soon" } }, "only notifications the shop changed");
  assert.equal(exported.checkoutTheme, undefined, "the default theme is not written");
  assert.deepEqual(planProfile(snapshot, parseStoreProfile(JSON.parse(JSON.stringify(exported)))), []);
});

test("JSON round-trips optional checkout logo width and dark inputs without a second change", () => {
  for (const layout of [{}, { logoWidthPx: 175, headerLayout: "inline" }]) {
    const theme = parseTheme({ ...layout, colorScheme: "dark", inputTransparent: true });
    const snapshot = { ...EMPTY, checkoutTheme: { theme: JSON.parse(JSON.stringify(theme)), version: 7 } };
    const profile = parseStoreProfile(JSON.parse(JSON.stringify(exportProfile(snapshot))));
    assert.deepEqual(planProfile(snapshot, profile), []);
    assert.deepEqual(planProfile(EMPTY, profile), [{ method: "PUT", path: "/checkout-theme", body: { ...profile.checkoutTheme, expectedVersion: 0 } }]);
  }
});

test("checkout profile plans only the changed settings and keeps blocks it does not name", () => {
  const block = { id: "quote", slot: "after_order_summary", order: 2, enabled: true, type: "quote_card", quote: "Great", attribution: "Visitor" };
  const existing = parseStoreProfile({ version: 1, checkoutBlocks: [{ ...block, id: "existing" }] });
  const current = { ...EMPTY, checkoutBlocks: { blocks: existing.checkoutBlocks!, version: 7 } };
  const profile = parseStoreProfile({ version: 1, checkoutBlocks: [block], checkoutSettings: { shippingPhone: "DONT_INCLUDE", emailMarketingPreselectCountries: ["US"] } });
  const plan = planProfile(current, profile);
  assert.deepEqual(plan[0], { method: "PATCH", path: "/checkout-settings", body: { emailMarketingPreselectCountries: ["US"], expectedVersion: 1 } });
  assert.deepEqual(plan[1].body, { blocks: [...existing.checkoutBlocks!, ...profile.checkoutBlocks!], expectedVersion: 7 });
  assert.deepEqual(planProfile(current, parseStoreProfile({ version: 1, checkoutBlocks: [] })), []);
  assert.throws(() => parseStoreProfile({ version: 1, checkoutSettings: { expectedVersion: 3 } }), /checkoutSettings/);
  assert.throws(() => parseStoreProfile({ version: 1, checkoutBlocks: [{ ...block, slot: "unknown" }] }), /checkoutBlocks/);
});

test("the example in docs/ is a valid profile", () => {
  const example = JSON.parse(readFileSync(new URL("../../docs/store-profile.example.json", import.meta.url), "utf8"));
  const profile = parseStoreProfile(example);
  assert.equal(profile.notifications?.order_confirmation?.heading, "Thank you!");
  assert.equal(planProfile(EMPTY, profile).length, 10, "every section; EMPTY lists one notification, so shipping_confirmation has no step here");
});

test("a profile's introText may not name a property every object has", () => {
  for (const name of ["__proto__", "constructor"]) {
    assert.throws(() => parseStoreProfile({ version: 1, notifications: { order_confirmation: { introText: `Hi {{ ${name} }}` } } }), /notifications\.order_confirmation\.introText/, name);
  }
});
