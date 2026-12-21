// urls.cartUrl: where the checkout page's "Return to cart" goes, and so where checkout.js's stale-session recovery sends the shopper
// (thanks.test.ts, "checkout.js after Pay"). HTTPS only and without credentials; unset or unusable, the storefront URL's /cart as before.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { settingsPatch } from "../shop/admin.ts";
import { ignoredReason, settingsFromEnv } from "../shop/settings.ts";
import { SETTING_PAGE } from "../shop/settings-registry.ts";
import { paymentsFromSettings } from "../shop/payments.ts";
import { checkoutDepsFor } from "./config.ts";
import { fixture } from "./checkout-page-test-support.ts";
import { checkoutPage } from "./checkout-page.ts";

const depsWith = (env: Record<string, string>) => {
  const settings = settingsFromEnv({ ARCHWAY_STOREFRONT_URL: "https://shop.example/", ...env });
  return checkoutDepsFor({}, settings, paymentsFromSettings(settings, {}));
};
const page = (cartUrl?: string) => checkoutPage({
  checkout: fixture("payment"), clientSecret: "cs_test_fixture_secret_x", sessionId: "cs_test_fixture", publishableKey: "pk_test_fixture", storefrontUrl: "https://shop.example",
  context: { shopName: "Test shop", policies: [], images: new Map(), legacy: new Map() }, countries: ["CA"], cartUrl,
});

describe("urls.cartUrl", () => {
  test("is a shop setting on the hosting page: an https address without credentials", () => {
    assert.equal(SETTING_PAGE["urls.cartUrl"], "hosting");
    assert.deepEqual(settingsPatch({ urls: { cartUrl: "https://shop.example/bag?from=checkout" } }), { "urls.cartUrl": "https://shop.example/bag?from=checkout" });
    assert.deepEqual(settingsPatch({ urls: { cartUrl: null } }), { "urls.cartUrl": null });
    assert.throws(() => settingsPatch({ urls: { cartUrl: "http://shop.example/cart" } }), /HTTPS/);
    assert.throws(() => settingsPatch({ urls: { cartUrl: "https://user:pw@shop.example/cart" } }), /credentials/);
    assert.throws(() => settingsPatch({ urls: { cartUrl: "javascript:alert(1)" } }), /HTTPS/);
    assert.equal(ignoredReason("urls.cartUrl", "https://shop.example/cart"), null);
    assert.equal(ignoredReason("urls.cartUrl", "http://shop.example/cart"), "invalid", "a stored http address is not used");
  });

  test("the checkout's cart address: the setting, else the storefront URL's /cart; an unusable value from the environment falls back too", () => {
    assert.equal(depsWith({}).cartUrl, "https://shop.example/cart");
    assert.equal(depsWith({ ARCHWAY_CART_URL: "https://shop.example/bag" }).cartUrl, "https://shop.example/bag");
    for (const bad of ["http://shop.example/bag", "https://u:p@shop.example/bag", "not a url", "javascript:alert(1)"]) {
      assert.equal(depsWith({ ARCHWAY_CART_URL: bad }).cartUrl, "https://shop.example/cart", bad);
    }
  });

  test("an address on another origin than the storefront's falls back to the storefront's /cart, however it is spelled", () => {
    for (const other of ["https://else.example/bag", "https:\\\\else.example\\bag", "https:/\\else.example\\bag", "https://shop.example.else.example/bag", "https://www.shop.example/bag", "https://shop.example:8443/bag"]) {
      assert.equal(depsWith({ ARCHWAY_CART_URL: other }).cartUrl, "https://shop.example/cart", other);
    }
    assert.equal(depsWith({ ARCHWAY_CART_URL: "https:\\\\shop.example\\bag" }).cartUrl, "https://shop.example/bag", "the storefront's own origin, as the browser reads it");
  });

  test("the page's Return to cart link goes to it; without it, to the storefront's /cart as before", () => {
    assert.match(page("https://shop.example/bag?x=1&y=2"), /<a class="back" href="https:\/\/shop\.example\/bag\?x=1&amp;y=2">Return to cart<\/a>/);
    assert.match(page(), /<a class="back" href="https:\/\/shop\.example\/cart">Return to cart<\/a>/);
  });
});
