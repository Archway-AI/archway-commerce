// checkout.addressAutocomplete: an opt-in Stripe Address Element over the page's own Delivery fields. Off (the default) the page and its policy
// are what they were. On, the page carries one empty slot for the element and its policy adds the one host the element's autocomplete loads.
// The element itself runs only in a browser with Stripe.js: checkout.js's wiring is tested in page-assets.test.ts against a stand-in.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { settingsPatch } from "../shop/admin.ts";
import { settingsFromEnv } from "../shop/settings.ts";
import { SETTING_PAGE } from "../shop/settings-registry.ts";
import { paymentsFromSettings } from "../shop/payments.ts";
import { checkoutDepsFor } from "./config.ts";
import { checkoutCsp } from "./checkout-page.ts";
import { FakeStripe, fakeDeps, newCart, seedShop, testApp, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

const MAPS = "https://maps.googleapis.com";
const directives = (csp: string) => new Map(csp.split(";").map((d) => d.trim().split(/\s+/)).map(([name, ...values]) => [name, values]));

describe("checkout.addressAutocomplete", () => {
  describe("the setting", () => {
    test("is a shop setting on the payment provider page, true or false, off when unset", () => {
      assert.equal(SETTING_PAGE["checkout.addressAutocomplete"], "payment-provider");
      assert.deepEqual(settingsPatch({ checkout: { addressAutocomplete: "true" } }), { "checkout.addressAutocomplete": "true" });
      assert.deepEqual(settingsPatch({ checkout: { addressAutocomplete: null } }), { "checkout.addressAutocomplete": null });
      assert.throws(() => settingsPatch({ checkout: { addressAutocomplete: "yes" } }), /Expected true or false/);
      const deps = (value?: string) => {
        const settings = settingsFromEnv(value === undefined ? {} : { CHECKOUT_ADDRESS_AUTOCOMPLETE: value });
        return checkoutDepsFor({}, settings, paymentsFromSettings(settings, {})).addressAutocomplete;
      };
      assert.deepEqual([deps(), deps("false"), deps("true")], [false, false, true]);
    });
  });

  describe("the policy", () => {
    test("off: Google Maps is not allowed, since nothing on the page loads it", () => {
      const off = directives(checkoutCsp(new Map()));
      assert.ok(!off.get("script-src")!.includes(MAPS));
      assert.ok(!off.get("connect-src")!.includes(MAPS));
    });
    test("on: Google Maps in script-src and connect-src, and nothing else differs", () => {
      const off = directives(checkoutCsp(new Map()));
      const on = directives(checkoutCsp(new Map(), { addressAutocomplete: true }));
      assert.deepEqual(on.get("script-src"), [...off.get("script-src")!, MAPS]);
      assert.deepEqual(on.get("connect-src"), [...off.get("connect-src")!.slice(0, 2), MAPS, ...off.get("connect-src")!.slice(2)]);
      for (const [name, values] of off) if (name !== "script-src" && name !== "connect-src") assert.deepEqual(on.get(name), values, name);
    });
  });

  describe("the page", () => {
    let t: Awaited<ReturnType<typeof testDatabase>>;
    let shop: Shop;
    before(async () => { t = await testDatabase("addr_auto"); shop = await seedShop(t.db, { flatShippingMinor: 500n }); });
    after(async () => { await t.drop(); });
    const open = async (addressAutocomplete?: boolean) => {
      const app = testApp(t.db, fakeDeps(new FakeStripe(), addressAutocomplete === undefined ? {} : { addressAutocomplete }));
      const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
      const res = await app.request(`/checkout/${cart.token}?key=${cart.key}`);
      assert.equal(res.status, 200);
      return { html: await res.text(), csp: directives(res.headers.get("content-security-policy") ?? "") };
    };

    test("off: no slot, no flag and no Google Maps in the policy", async () => {
      for (const setting of [undefined, false]) {
        const { html, csp } = await open(setting);
        assert.ok(!html.includes("address-element") && !html.includes("data-address-autocomplete"));
        assert.ok(!csp.get("script-src")!.includes(MAPS));
      }
    });

    test("on: one empty slot at the top of Delivery, above the page's own fields, and the policy allows Google Maps", async () => {
      const { html, csp } = await open(true);
      assert.match(html, /data-address-autocomplete="1"/);
      const delivery = /<section class="step" data-archway-slot="delivery"[\s\S]*?<\/section>/.exec(html)![0];
      assert.match(delivery, /<h2 id="delivery-h">Delivery<\/h2>\n<div id="address-element" class="slot address-slot" data-archway-slot="address-autocomplete"><\/div>\n<div id="delivery-fields" /);
      assert.equal(delivery.match(/data-archway-slot="address-autocomplete"/g)?.length, 1);
      assert.match(delivery, /<div class="field field-country"><label for="f-country">Country<\/label><select id="f-country"/);
      assert.match(delivery, /id="f-address1"/, "the page's own fields stay: they are the fallback and what is sent");
      assert.ok(csp.get("script-src")!.includes(MAPS) && csp.get("connect-src")!.includes(MAPS));
    });
  });
});
