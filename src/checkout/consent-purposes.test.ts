// The shopper's consent, purpose by purpose, as the custom pixels need it (analytics, marketing, preferences, sale of data), and
// Shopify's _cmp_a consent cookie read so that one that cannot be read is a no.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { consentFrom, consentPurposes, cookieConsent } from "./assets/analytics.js";

const cmp = (value: unknown) => `_cmp_a=${encodeURIComponent(JSON.stringify(value))}`;
const ALL = { analytics: true, marketing: true, preferences: true, saleOfData: true };
const NONE = { analytics: false, marketing: false, preferences: false, saleOfData: false };

describe("the _cmp_a and archway_consent cookies", () => {
  test("Shopify's purposes: a analytics, m marketing, p preferences, s sale of data; only true is yes", () => {
    assert.deepEqual(cookieConsent(cmp({ purposes: { a: true, m: false, p: true, s: false }, display_banner: false, sale_of_data_region: false })), { analytics: true, marketing: false, preferences: true, saleOfData: false });
    assert.deepEqual(cookieConsent(cmp({ purposes: { a: "true", m: 1, p: true, s: true } })), { analytics: false, marketing: false, preferences: true, saleOfData: true });
    assert.deepEqual(cookieConsent(`archway_consent=${encodeURIComponent(JSON.stringify(ALL))}`), ALL);
  });
  test("a cookie that is there but cannot be read is a no for every purpose, never no answer", () => {
    for (const bad of ["_cmp_a=%ZZ", "_cmp_a=not-json", "_cmp_a=%7B", cmp(null), cmp([]), cmp({ purposes: "all" }), cmp({ con: { CMP: { a: "1" } } }), "archway_consent=%ZZ", "archway_consent=%5B%5D"]) {
      assert.deepEqual(cookieConsent(bad), NONE, bad);
    }
    assert.equal(cookieConsent("other=1"), null);
    assert.equal(cookieConsent(""), null);
  });
  test("an opt_out shop does not read an unreadable cookie as the default yes", () => {
    const win = { navigator: {} };
    assert.deepEqual(consentFrom(win, false, { mode: "opt_out", cookie: "_cmp_a=%ZZ" }), { analytics: false, marketing: false });
    assert.deepEqual(consentFrom(win, false, { mode: "opt_out", cookie: "" }), { analytics: true, marketing: true });
  });
});

describe("consentPurposes", () => {
  test("the same order as consentFrom: the banner, Shopify's API, the cookie, then the shop's default", () => {
    assert.deepEqual(consentPurposes({ navigator: {}, archwayConsent: { analytics: true, marketing: true, preferences: true } }), { analytics: true, marketing: true, preferences: true, saleOfData: false });
    const privacy = { analyticsProcessingAllowed: () => true, marketingAllowed: () => false, preferencesProcessingAllowed: () => true, saleOfDataAllowed: () => true };
    assert.deepEqual(consentPurposes({ navigator: {}, Shopify: { customerPrivacy: privacy } }), { analytics: true, marketing: false, preferences: true, saleOfData: true });
    assert.deepEqual(consentPurposes({ navigator: {} }, false, { cookie: cmp({ purposes: { a: true, m: true, p: false, s: true } }) }), { analytics: true, marketing: true, preferences: false, saleOfData: true });
    assert.deepEqual(consentPurposes({ navigator: {} }, false, { mode: "opt_out" }), ALL);
    assert.deepEqual(consentPurposes({ navigator: {} }, false, { mode: "opt_in" }), NONE);
    assert.deepEqual(consentPurposes({ navigator: {} }), NONE);
  });
  test("Global Privacy Control turns off marketing and the sale of data, whatever says yes", () => {
    assert.deepEqual(consentPurposes({ navigator: { globalPrivacyControl: true }, archwayConsent: ALL }), { analytics: true, marketing: false, preferences: true, saleOfData: false });
    assert.deepEqual(consentPurposes({ navigator: { globalPrivacyControl: true } }, false, { mode: "opt_out" }), { analytics: true, marketing: false, preferences: true, saleOfData: false });
  });
  test("no purpose counts without analytics, and a throwing API is a no", () => {
    assert.deepEqual(consentPurposes({ navigator: {}, archwayConsent: { analytics: false, marketing: true, preferences: true, saleOfData: true } }), NONE);
    const throwing = { analyticsProcessingAllowed: () => true, marketingAllowed: () => { throw new Error("x"); }, preferencesProcessingAllowed: () => true, saleOfDataAllowed: () => true };
    assert.deepEqual(consentPurposes({ navigator: {}, Shopify: { customerPrivacy: throwing } }), { analytics: true, marketing: false, preferences: true, saleOfData: true });
  });
  test("it agrees with consentFrom on analytics and marketing", () => {
    const shapes = [{ navigator: {}, archwayConsent: { analytics: true, marketing: true } }, { navigator: { globalPrivacyControl: true }, archwayConsent: { analytics: true, marketing: true } }, { navigator: {} }];
    for (const win of shapes) for (const mode of ["opt_in", "opt_out"]) {
      const p = consentPurposes(win, false, { mode });
      assert.deepEqual(consentFrom(win, false, { mode }), { analytics: p.analytics, marketing: p.marketing });
    }
  });
});
